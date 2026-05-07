import { Resolver } from "node:dns/promises";
import { checkSsl } from "./ssl";
import { checkHttp } from "./http";
import {
  db,
  paymentGatewaysTable,
  paymentGatewayChecksTable,
  type PaymentGateway,
} from "@workspace/db";
import { eq } from "drizzle-orm";
import { logger } from "../lib/logger";

const DNS_TIMEOUT_MS = 5000;

export interface GatewayCheckResult {
  dnsStatus: "ok" | "failed" | "timeout";
  dnsResolveMs: number | null;
  resolvedIp: string | null;
  sslStatus: string | null;
  sslDaysRemaining: number | null;
  sslIssuer: string | null;
  httpStatus: number | null;
  httpResponseTimeMs: number | null;
  httpCheckStatus: "ok" | "slow" | "down" | "error" | null;
  paymentPageStatus: number | null;
  paymentPageResponseTimeMs: number | null;
  paymentPageCheckStatus: "ok" | "slow" | "down" | "error" | null;
  overallStatus: "up" | "degraded" | "down" | "unknown";
  errorMessage: string | null;
}

async function dnsCheck(
  host: string,
): Promise<{ status: "ok" | "failed" | "timeout"; resolveMs: number | null; ip: string | null }> {
  const resolver = new Resolver();
  resolver.setServers(["1.1.1.1", "8.8.8.8"]);
  const start = Date.now();
  const timer = setTimeout(() => resolver.cancel(), DNS_TIMEOUT_MS);
  try {
    const addrs = await resolver.resolve4(host);
    clearTimeout(timer);
    return {
      status: "ok",
      resolveMs: Date.now() - start,
      ip: addrs[0] ?? null,
    };
  } catch (err: unknown) {
    clearTimeout(timer);
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("cancel") || msg.includes("timeout")) {
      return { status: "timeout", resolveMs: null, ip: null };
    }
    return { status: "failed", resolveMs: null, ip: null };
  }
}

function deriveHttpCheckStatus(
  httpStatus: number | null,
  responseTimeMs: number | null,
): "ok" | "slow" | "down" | "error" {
  if (httpStatus === null) return "down";
  if (httpStatus >= 500) return "error";
  if (httpStatus >= 400) return "error";
  if (responseTimeMs && responseTimeMs > 5000) return "slow";
  return "ok";
}

function deriveOverallStatus(r: Omit<GatewayCheckResult, "overallStatus">): "up" | "degraded" | "down" | "unknown" {
  // DNS failure = down
  if (r.dnsStatus === "failed") return "down";
  if (r.dnsStatus === "timeout") return "down";

  // HTTP main domain failure = down
  if (r.httpCheckStatus === "down" || r.httpCheckStatus === "error") {
    // If SSL is invalid/expired, mark as degraded rather than down (SSL-specific problem)
    if (r.sslStatus === "expired" || r.sslStatus === "invalid") return "degraded";
    return "down";
  }

  // If any check shows degradation
  const degraded =
    r.sslStatus === "expiring_soon" ||
    r.sslStatus === "expired" ||
    r.httpCheckStatus === "slow" ||
    r.paymentPageCheckStatus === "error" ||
    r.paymentPageCheckStatus === "down" ||
    r.paymentPageCheckStatus === "slow";

  if (degraded) return "degraded";

  // All ok
  if (r.httpCheckStatus === "ok") return "up";

  return "unknown";
}

export async function runGatewayCheck(gateway: PaymentGateway): Promise<GatewayCheckResult> {
  const host = gateway.baseDomain.replace(/^https?:\/\//, "").split("/")[0];

  // DNS
  const dns = await dnsCheck(host);

  // SSL (only if DNS resolved)
  let sslStatus: string | null = null;
  let sslDaysRemaining: number | null = null;
  let sslIssuer: string | null = null;
  if (dns.status === "ok") {
    try {
      const ssl = await checkSsl(host);
      sslStatus = ssl.status;
      sslDaysRemaining = ssl.daysRemaining;
      sslIssuer = ssl.issuer;
    } catch {
      sslStatus = "unknown";
    }
  }

  // HTTP main domain
  let httpStatus: number | null = null;
  let httpResponseTimeMs: number | null = null;
  let httpCheckStatus: "ok" | "slow" | "down" | "error" | null = null;
  if (dns.status === "ok") {
    try {
      const mainUrl = gateway.baseDomain.startsWith("http")
        ? gateway.baseDomain
        : `https://${gateway.baseDomain}`;
      const http = await checkHttp(mainUrl);
      httpStatus = http.httpStatus;
      httpResponseTimeMs = http.responseTimeMs;
      httpCheckStatus = deriveHttpCheckStatus(http.httpStatus, http.responseTimeMs);
    } catch {
      httpCheckStatus = "down";
    }
  }

  // Payment page
  let paymentPageStatus: number | null = null;
  let paymentPageResponseTimeMs: number | null = null;
  let paymentPageCheckStatus: "ok" | "slow" | "down" | "error" | null = null;
  if (gateway.paymentPageUrl && dns.status === "ok") {
    try {
      const http = await checkHttp(gateway.paymentPageUrl);
      paymentPageStatus = http.httpStatus;
      paymentPageResponseTimeMs = http.responseTimeMs;
      paymentPageCheckStatus = deriveHttpCheckStatus(http.httpStatus, http.responseTimeMs);
    } catch {
      paymentPageCheckStatus = "down";
    }
  }

  const partial: Omit<GatewayCheckResult, "overallStatus"> = {
    dnsStatus: dns.status,
    dnsResolveMs: dns.resolveMs,
    resolvedIp: dns.ip,
    sslStatus,
    sslDaysRemaining,
    sslIssuer,
    httpStatus,
    httpResponseTimeMs,
    httpCheckStatus,
    paymentPageStatus,
    paymentPageResponseTimeMs,
    paymentPageCheckStatus,
    errorMessage: null,
  };

  const overallStatus = deriveOverallStatus(partial);
  return { ...partial, overallStatus };
}

export async function runAndPersistGatewayCheck(gateway: PaymentGateway): Promise<GatewayCheckResult> {
  let result: GatewayCheckResult;
  try {
    result = await runGatewayCheck(gateway);
  } catch (err) {
    result = {
      dnsStatus: "failed",
      dnsResolveMs: null,
      resolvedIp: null,
      sslStatus: null,
      sslDaysRemaining: null,
      sslIssuer: null,
      httpStatus: null,
      httpResponseTimeMs: null,
      httpCheckStatus: "down",
      paymentPageStatus: null,
      paymentPageResponseTimeMs: null,
      paymentPageCheckStatus: null,
      overallStatus: "unknown",
      errorMessage: err instanceof Error ? err.message : "Unknown error",
    };
  }

  // Persist check record
  await db.insert(paymentGatewayChecksTable).values({
    gatewayId: gateway.id,
    dnsStatus: result.dnsStatus,
    dnsResolveMs: result.dnsResolveMs,
    resolvedIp: result.resolvedIp,
    sslStatus: result.sslStatus,
    sslDaysRemaining: result.sslDaysRemaining,
    sslIssuer: result.sslIssuer,
    httpStatus: result.httpStatus,
    httpResponseTimeMs: result.httpResponseTimeMs,
    httpCheckStatus: result.httpCheckStatus,
    paymentPageStatus: result.paymentPageStatus,
    paymentPageResponseTimeMs: result.paymentPageResponseTimeMs,
    paymentPageCheckStatus: result.paymentPageCheckStatus,
    overallStatus: result.overallStatus,
    errorMessage: result.errorMessage,
  });

  // Update gateway status
  await db
    .update(paymentGatewaysTable)
    .set({
      status: result.overallStatus,
      lastCheckedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(paymentGatewaysTable.id, gateway.id));

  return result;
}

export async function runAllGatewayChecks(): Promise<void> {
  const gateways = await db
    .select()
    .from(paymentGatewaysTable)
    .then((rows) => rows.filter((g) => g.enabled));

  logger.info({ count: gateways.length }, "Running gateway health checks");

  for (const gw of gateways) {
    try {
      await runAndPersistGatewayCheck(gw);
    } catch (err) {
      logger.error({ err, gatewayId: gw.id, domain: gw.baseDomain }, "Gateway check failed");
    }
  }

  logger.info("Gateway health checks complete");
}
