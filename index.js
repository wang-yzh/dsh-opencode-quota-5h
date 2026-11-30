/**
 * dsh-opencode-quota-5h:OpenCode Go 用量底栏状态条(Host 半)。
 *
 * 查询 OpenCode Go 订阅用量接口:
 *
 *   GET https://opencode.ai/inference/go/v1/usage
 *   Authorization: Bearer <OPENCODE_GO_API_KEY>
 *
 * 官方接口按 rolling / weekly / monthly 返回已用百分比与重置时间。不同模型
 * 的额度金额不同,因此只展示百分比,不做美元换算。
 *
 * API key 通过 Harness credentials seam 解析 `credentialRef`(默认
 * OPENCODE_GO_API_KEY),不经过浏览器。结果经同源
 * GET /opencode-quota/stats 返回给底栏组件,成功结果缓存 30s,失败不缓存。
 *
 * 路由绑定 `webServer` 服务实例:服务重新提供时自动重新注册,服务撤走时
 * 自动注销。该路由不在 Harness `/api` 前缀下,因此用
 * `ctx.connection.requestRejection` 补上 Host/Origin 栅栏与浏览器 cookie 鉴权。
 *
 * @module dsh-opencode-quota-5h
 */

export const name = "opencode-quota";
export const inject = ["credentials"];

const DEFAULT_API_BASE_URL = "https://opencode.ai/inference/go/v1";
const DEFAULT_CREDENTIAL_REF = "OPENCODE_GO_API_KEY";
const DEFAULT_CACHE_MS = 30_000;
const REQUEST_TIMEOUT_MS = 12_000;
const ROUTE_PATH = "/opencode-quota/stats";
const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PERIOD_KEYS = ["rolling", "weekly", "monthly"];
// 月度是唯一标准：月度时间应到 T 同时作为三个窗口的刻度；5 小时 / 每周
// 不再按各自窗口时间算应到，只把 T 当作各自额度的月度标准。
const DAILY_MS = 86_400_000;
const STALE_AFTER_MS = 60 * 1000;

function resolveConfig(raw, warn) {
  const config = raw && typeof raw === "object" ? raw : {};
  const report = typeof warn === "function" ? warn : () => {};
  let credentialRef = DEFAULT_CREDENTIAL_REF;
  if (typeof config.credentialRef === "string" && config.credentialRef.trim()) {
    const candidate = config.credentialRef.trim();
    // credentials seam 的引用名是 POSIX shell 标识符;非法名字永远解析不到,
    // 这里退回默认值并留一条 host 日志,比运行时静默失败更好排查。
    if (CREDENTIAL_REF_PATTERN.test(candidate)) {
      credentialRef = candidate;
    } else {
      report(
        `ignoring invalid credentialRef ${JSON.stringify(candidate)} (expected a POSIX shell identifier); using ${DEFAULT_CREDENTIAL_REF}`,
      );
    }
  }
  return {
    apiBaseUrl:
      typeof config.apiBaseUrl === "string" && config.apiBaseUrl.trim()
        ? config.apiBaseUrl.replace(/\/+$/, "")
        : DEFAULT_API_BASE_URL,
    credentialRef,
    cacheMs:
      Number.isFinite(config.cacheMs) && config.cacheMs >= 1000
        ? config.cacheMs
        : DEFAULT_CACHE_MS,
  };
}

/** 带机器可读 code 的错误:handler 靠它区分「没配 key」和「上游失败」。 */
function usageError(message, code, status) {
  const error = new Error(message);
  if (code !== void 0) error.code = code;
  if (status !== void 0) error.status = status;
  return error;
}

async function resolveApiKey(ctx, ref) {
  const resolved = await ctx.credentials.resolve(ref);
  if (!resolved || typeof resolved.value !== "string" || resolved.value.length === 0) {
    throw usageError(
      `credential "${ref}" is not configured`,
      "credential_not_configured",
    );
  }
  return resolved.value;
}

function truncateErrorBody(body) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  if (!text) return "";
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

async function fetchUsage(apiBaseUrl, apiKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${apiBaseUrl}/usage`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
      },
      signal: controller.signal,
      cache: "no-store",
    });
    const body = await response.text();
    if (!response.ok) {
      throw usageError(
        `usage API returned HTTP ${response.status}: ${truncateErrorBody(body)}`,
        "upstream_error",
        response.status,
      );
    }
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      throw usageError("usage API returned invalid JSON", "upstream_error");
    }
    const usage = payload?.usage;
    if (!usage || typeof usage !== "object") {
      throw usageError('usage API response is missing "usage"', "upstream_error");
    }
    return usage;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 单个窗口的百分比投影。缺失或非法时返回 null 而不是抛错:上游偶尔只回
 * 部分窗口,整体失败会让本来能显示的窗口一起消失。
 */
function projectPeriod(key, raw) {
  const entry = raw && typeof raw === "object" ? raw : null;
  const percent =
    entry && typeof entry.percent === "number" && Number.isFinite(entry.percent)
      ? Math.min(100, Math.max(0, entry.percent))
      : null;
  if (percent === null) return null;
  return {
    key,
    status: typeof entry.status === "string" ? entry.status : "unknown",
    percent,
    remainingPercent: Math.max(0, Math.min(100, 100 - percent)),
    resetsAt: typeof entry.resetsAt === "string" ? entry.resetsAt : null,
  };
}

/** 从 resetsAt 倒推一个 UTC 日历月；目标月没有该日时收拢到当月最后一天。 */
function subtractMonthUtc(ms) {
  const date = new Date(ms);
  const targetMonth = date.getUTCMonth() - 1;
  const targetYear = date.getUTCFullYear() + Math.floor(targetMonth / 12);
  const normalizedMonth = ((targetMonth % 12) + 12) % 12;
  const daysInTargetMonth = new Date(
    Date.UTC(targetYear, normalizedMonth + 1, 0),
  ).getUTCDate();
  return Date.UTC(
    targetYear,
    normalizedMonth,
    Math.min(date.getUTCDate(), daysInTargetMonth),
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
    date.getUTCMilliseconds(),
  );
}

/** 月度时间应到；返回目标百分比、周期天数与剩余天数。 */
function monthlyTargetAt(period, nowMs) {
  if (!period || typeof period.percent !== "number" || !Number.isFinite(period.percent)) {
    return null;
  }
  const endMs = typeof period.resetsAt === "string" ? Date.parse(period.resetsAt) : NaN;
  if (!Number.isFinite(endMs)) return null;
  if (nowMs > endMs + STALE_AFTER_MS) return null;
  const startMs = subtractMonthUtc(endMs);
  const durationMs = endMs - startMs;
  if (!(durationMs > 0)) return null;
  const elapsedMs = Math.min(durationMs, Math.max(0, nowMs - startMs));
  const targetPercent = (elapsedMs / durationMs) * 100;
  const durationDays = durationMs / DAILY_MS;
  const remainingDays = ((100 - targetPercent) / 100) * durationDays;
  return { targetPercent, durationDays, remainingDays };
}

/**
 * 以月度为准的三窗口快照：
 * - 月度时间应到 T 是唯一标准；月度差 = max(0, T - 已用)；
 * - 5 小时还需 = 月度差 / 20%，每周还需 = 月度差 / 50%；
 * - 进度条目标刻度 = 已用 + 还需（封顶 100），所以月度到 T 时三根条一起到刻度；
 * - 月度过量（已用 > T）后，5 小时 / 每周不再设标准；
 * - 日均只描述「月度差按剩余天数摊」。
 */
function computePace(periods, nowMs) {
  const result = {
    at: nowMs,
    over: false,
    atTarget: false,
    targetPercent: null,
    gapPercent: null,
    dailyAveragePercent: null,
    dailyNormalPercent: null,
    factor: null,
    windows: {},
  };
  const monthly = periods && typeof periods === "object" ? periods.monthly : null;
  const monthlyTarget = monthlyTargetAt(monthly, nowMs);
  if (!monthlyTarget) return result;

  const used = monthly.percent;
  const target = monthlyTarget.targetPercent;
  const over = used > target;
  const atTarget = used >= target;
  const gap = Math.max(0, target - used);
  result.targetPercent = target;
  result.over = over;
  result.atTarget = atTarget;
  result.gapPercent = gap;
  result.dailyNormalPercent = 100 / monthlyTarget.durationDays;
  result.windows.monthly = {
    targetPercent: target,
    state: over ? "over" : "under",
    deltaPercent: used - target,
  };
  if (over) return result;

  if (gap > 0 && target < 100 && monthlyTarget.remainingDays > 0) {
    const dailyAverage = Math.min(100, gap / monthlyTarget.remainingDays);
    result.dailyAveragePercent = dailyAverage;
    if (result.dailyNormalPercent > 0) {
      result.factor = dailyAverage / result.dailyNormalPercent;
    }
  }

  for (const key of ["weekly", "rolling"]) {
    const period = periods[key];
    if (!period || typeof period.percent !== "number" || !Number.isFinite(period.percent)) {
      continue;
    }
    const share = key === "weekly" ? 0.5 : 0.2;
    const targetTotal = gap > 0 ? Math.min(100, gap / share) : period.percent;
    const need = Math.max(0, targetTotal - period.percent);
    result.windows[key] = {
      targetPercent: targetTotal,
      needPercent: need,
      state: period.percent > targetTotal ? "over" : "under",
      deltaPercent: period.percent - targetTotal,
    };
  }

  return result;
}

async function collectUsage(ctx, config) {
  const apiKey = await resolveApiKey(ctx, config.credentialRef);
  const usage = await fetchUsage(config.apiBaseUrl, apiKey);
  const periods = {};
  for (const key of PERIOD_KEYS) {
    const period = projectPeriod(key, usage[key]);
    if (period !== null) periods[key] = period;
  }
  if (Object.keys(periods).length === 0) {
    throw usageError("usage API returned no usable periods", "upstream_error");
  }
  const generatedAt = Date.now();
  return {
    ok: true,
    provider: "opencode-go",
    generatedAt,
    periods,
    pace: computePace(periods, generatedAt),
  };
}

async function collectCached(ctx, config, cache) {
  const hit = cache.value;
  if (hit && Date.now() - cache.at < config.cacheMs) return hit;
  // 并发面板/重试共用一次上游请求;只缓存成功结果,失败下次照常重试。
  if (cache.pending !== null) return cache.pending;
  const pending = collectUsage(ctx, config)
    .then((value) => {
      cache.at = Date.now();
      cache.value = value;
      return value;
    })
    .finally(() => {
      cache.pending = null;
    });
  cache.pending = pending;
  return pending;
}

/** 路由命中前的 Host/Origin 与登录校验;老 Harness 没有该 seam 时跳过。 */
function requestRejected(ctx, req, res) {
  const connection = ctx.get("connection");
  if (!connection || typeof connection.requestRejection !== "function") return false;
  const rejection = connection.requestRejection(req);
  if (rejection === void 0) return false;
  res.writeHead(rejection);
  res.end();
  return true;
}

function sendJson(req, res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(req.method === "HEAD" ? void 0 : body);
}

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig, (message) => {
    ctx.logger?.warn?.(`opencode-quota: ${message}`);
  });
  // 缓存属于本 fiber 而不是模块:reload/uninject 后不会继续供应上一代快照,
  // 两条不同配置的 row 也不会共用同一个缓存。
  const cache = { at: 0, value: null, pending: null };

  const handler = async (req, res) => {
    if (requestRejected(ctx, req, res)) return;
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" });
      res.end();
      return;
    }
    try {
      const snapshot = await collectCached(ctx, config, cache);
      sendJson(req, res, 200, snapshot);
    } catch (error) {
      // 上游响应体只写进 host 日志,不回显给浏览器。
      const notConfigured = error?.code === "credential_not_configured";
      const status = notConfigured ? 424 : 500;
      const code = notConfigured ? "credential_not_configured" : "usage_query_failed";
      ctx.logger?.warn?.(
        notConfigured
          ? `opencode-quota: credential "${config.credentialRef}" is not configured`
          : `opencode-quota: usage query failed (HTTP ${error?.status ?? "n/a"})`,
      );
      sendJson(req, res, status, {
        ok: false,
        provider: "opencode-go",
        generatedAt: Date.now(),
        code,
        error: notConfigured ? "credential not configured" : "usage query failed",
      });
    }
  };

  // 绑定到 webServer 服务实例:profile patch 重载 / HMR 换掉 webserver 时,
  // effect 随旧服务销毁、随新服务重新注册,不会留下失效的路由表项。
  ctx.inject(["webServer"], (webCtx) => {
    webCtx.effect(() => {
      try {
        return webCtx.webServer.register({ kind: "exact", path: ROUTE_PATH, handler });
      } catch (error) {
        ctx.logger?.warn?.(
          `opencode-quota: could not register the usage route (another instance may own it): ${String(error?.message ?? error)}`,
        );
        return () => {};
      }
    }, "opencode-quota: usage route");
  });
}

/** 测试钩子:单测直接驱动换算逻辑。 */
export const _internals = {
  ROUTE_PATH,
  collectUsage,
  fetchUsage,
  projectPeriod,
  resolveConfig,
  sendJson,
  subtractMonthUtc,
  monthlyTargetAt,
  computePace,
};
