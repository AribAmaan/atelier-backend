import { SignJWT, jwtVerify } from "jose";
import bcrypt from "bcryptjs";
import { createHmac } from "node:crypto";
import type { Request, Response } from "express";
import { touchActivity } from "./activity";
import { prisma } from "./db";

export const COOKIE_NAME = "session";
const SESSION_DURATION_SECONDS = 60 * 60 * 24 * 30; // 30 days

function getSecretKey() {
  const secret = process.env.SESSION_SECRET;
  if (!secret) {
    throw new Error("SESSION_SECRET is not set. Copy .env.example to .env and fill it in.");
  }
  return new TextEncoder().encode(secret);
}

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string) {
  return bcrypt.compare(password, hash);
}

function credentialVersion(passwordHash: string): string {
  return createHmac("sha256", getSecretKey()).update(passwordHash).digest("hex");
}

export async function createSessionToken(userId: string, passwordHash?: string) {
  const hash = passwordHash ?? (await prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true } }))?.passwordHash;
  if (!hash) throw new Error("Account not found.");
  return new SignJWT({ userId, credentialVersion: credentialVersion(hash) })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_DURATION_SECONDS}s`)
    .sign(getSecretKey());
}

export async function verifySessionToken(token: string): Promise<{ userId: string; credentialVersion: string } | null> {
  try {
    const { payload } = await jwtVerify(token, getSecretKey(), { algorithms: ["HS256"] });
    if (typeof payload.userId === "string" && typeof payload.credentialVersion === "string") {
      return { userId: payload.userId, credentialVersion: payload.credentialVersion };
    }
    return null;
  } catch {
    return null;
  }
}

// The frontend (Netlify) and backend (Render) may live on different origins or
// behind a same-origin proxy / shared custom domain.
// - When the request is same-origin / same-site (e.g. Netlify _redirects proxy
//   or shared root domain via COOKIE_DOMAIN), use SameSite=Lax so iPhone Safari
//   never treats the login cookie as third-party under ITP.
// - When called directly cross-site in production, use SameSite=None; Secure;
//   Partitioned (CHIPS), while Bearer token auth (returned by /login, /register,
//   and /google) remains the fallback for browsers that block third-party cookies.
function isSameSiteRequest(req?: Request, cookieDomain?: string): boolean {
  if (!req) return false;
  const fetchSite = typeof req.headers["sec-fetch-site"] === "string"
    ? req.headers["sec-fetch-site"].trim().toLowerCase()
    : "";
  if (fetchSite === "same-origin" || fetchSite === "same-site") return true;
  if (fetchSite === "cross-site") return false;

  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  if (!originHeader) return false;
  try {
    const originHost = new URL(originHeader).hostname.toLowerCase();
    const rawHost = (typeof req.headers["x-forwarded-host"] === "string" ? req.headers["x-forwarded-host"].split(",")[0] : req.headers.host) ?? "";
    const reqHost = rawHost.trim().split(":")[0].toLowerCase();
    if (reqHost && originHost === reqHost) return true;
    if (cookieDomain) {
      const bare = cookieDomain.replace(/^\./, "").toLowerCase();
      if (originHost === bare || originHost.endsWith(`.${bare}`)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function sessionCookieOptions(req?: Request): {
  httpOnly: boolean;
  secure: boolean;
  sameSite: "lax" | "strict" | "none";
  path: string;
  domain?: string;
  partitioned?: boolean;
} {
  const isProduction = process.env.NODE_ENV === "production";
  const domain = process.env.COOKIE_DOMAIN?.trim() || undefined;
  const envSameSite = process.env.COOKIE_SAME_SITE?.trim().toLowerCase();
  const forwardedProto = typeof req?.headers["x-forwarded-proto"] === "string"
    ? req.headers["x-forwarded-proto"].split(",")[0].trim().toLowerCase()
    : "";
  const isHttps = isProduction || Boolean(req?.secure) || forwardedProto === "https";

  let sameSite: "lax" | "strict" | "none";
  if (envSameSite === "lax" || envSameSite === "strict" || envSameSite === "none") {
    sameSite = envSameSite;
  } else if (!isProduction) {
    sameSite = "lax";
  } else if (isSameSiteRequest(req, domain)) {
    sameSite = "lax";
  } else {
    sameSite = "none";
  }

  const secure = sameSite === "none" ? true : isHttps;
  const partitioned = sameSite === "none" && secure ? true : undefined;

  return {
    httpOnly: true,
    secure,
    sameSite,
    path: "/",
    ...(domain ? { domain } : {}),
    ...(partitioned ? { partitioned } : {}),
  };
}

export function setSessionCookie(res: Response, token: string, req?: Request) {
  res.cookie(COOKIE_NAME, token, {
    ...sessionCookieOptions(req),
    maxAge: SESSION_DURATION_SECONDS * 1000,
  } as any);
}

export function clearSessionCookie(res: Response, req?: Request) {
  res.clearCookie(COOKIE_NAME, sessionCookieOptions(req) as any);
}

export async function getCurrentUserId(req: Request): Promise<string | null> {
  const token = getTokenFromRequest(req);
  if (!token) return null;
  const session = await verifySessionToken(token);
  if (!session?.userId) return null;

  const user = await prisma.user.findUnique({
    where: { id: session.userId },
    select: { deletedAt: true, passwordHash: true, membershipTier: true, membershipRenewsAt: true },
  });
  if (!user || user.deletedAt || session.credentialVersion !== credentialVersion(user.passwordHash)) return null;

  if (user.membershipTier !== "free" && user.membershipRenewsAt && user.membershipRenewsAt <= new Date()) {
    await prisma.user.updateMany({
      where: { id: session.userId, membershipRenewsAt: { lte: new Date() } },
      data: { membershipTier: "free", membershipRenewsAt: null },
    });
  }
  touchActivity(session.userId);
  return session.userId;
}

function getTokenFromRequest(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && /^Bearer /i.test(authHeader)) {
    return authHeader.slice(7).trim() || null;
  }
  const cookieToken = req.cookies?.[COOKIE_NAME];
  if (typeof cookieToken === "string" && cookieToken) return cookieToken;
  return null;
}
