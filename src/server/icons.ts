import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "../config/env.js";

export const ASSETS_URL_PREFIX = "/assets/";

const ASSETS_DIR = fileURLToPath(new URL("../assets/", import.meta.url));

export interface IconAsset {
  readonly fileName: string;
  readonly mimeType: "image/png";
  readonly sizes: readonly string[];
  readonly theme: "light" | "dark";
}

export const ICON_ASSETS = [
  {
    fileName: "kagelogic_light_logo_fav.png",
    mimeType: "image/png",
    sizes: ["48x48"],
    theme: "light",
  },
  {
    fileName: "kagelogic_dark_logo_fav.png",
    mimeType: "image/png",
    sizes: ["48x48"],
    theme: "dark",
  },
] as const satisfies readonly IconAsset[];

export interface ServerIcon {
  src: string;
  mimeType: string;
  sizes: string[];
  theme: "light" | "dark";
}

function isLocalHost(hostHeader: string): boolean {
  const lower = hostHeader.trim().toLowerCase();
  if (lower === "::1" || lower.startsWith("[::1]")) return true;

  const hostname = lower.startsWith("[")
    ? lower.slice(1, lower.indexOf("]"))
    : lower.replace(/:\d+$/, "");

  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.startsWith("127.") ||
    hostname === "0.0.0.0"
  );
}

export function resolvePublicBaseUrl(allowedHosts: ReadonlySet<string>): string | undefined {
  for (const rawHost of allowedHosts) {
    const host = rawHost.trim();
    if (!host || isLocalHost(host)) continue;

    const scheme = host.endsWith(":80") ? "http" : "https";
    return `${scheme}://${host}`;
  }
  return undefined;
}

export function buildServerIcons(
  config: Pick<AppConfig, "allowedHosts">,
): ServerIcon[] | undefined {
  const baseUrl = resolvePublicBaseUrl(config.allowedHosts);
  if (!baseUrl) return undefined;

  return ICON_ASSETS.map((icon) => ({
    src: `${baseUrl}${ASSETS_URL_PREFIX}${icon.fileName}`,
    mimeType: icon.mimeType,
    sizes: [...icon.sizes],
    theme: icon.theme,
  }));
}

export function resolveIconAsset(
  fileName: string,
): { readonly filePath: string; readonly mimeType: string } | undefined {
  const icon = ICON_ASSETS.find((item) => item.fileName === fileName);
  if (!icon) return undefined;

  return {
    filePath: path.join(ASSETS_DIR, icon.fileName),
    mimeType: icon.mimeType,
  };
}
