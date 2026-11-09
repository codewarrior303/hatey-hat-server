import { ObjectId } from "mongodb";
import { ApiError } from "./ApiError.js";

/** Parses a route param into an ObjectId or throws a 400. */
export function toObjectId(value: unknown, label = "id"): ObjectId {
  if (typeof value !== "string" || !ObjectId.isValid(value) || new ObjectId(value).toHexString() !== value.toLowerCase()) {
    throw ApiError.badRequest(`Invalid ${label}`, [{ field: label, message: "Must be a valid 24-character ObjectId" }]);
  }
  return new ObjectId(value);
}

/** Escapes user input before embedding it in a RegExp. */
export function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Capitalizes the first letter of a string while preserving the rest */
export function capitalizeFirst(value: string | null | undefined): string {
  if (!value || typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/** Converts a title to a clean, URL-safe slug supporting English and Bengali characters */
export function slugify(text: string): string {
  return text
    .toString()
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^\w\u0980-\u09FF-]+/g, "")
    .replace(/--+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
}

/** Upgrades image URLs (Unsplash, Google, Pexels, Cloudinary, Imgur, Wikimedia, etc.) to 2K/4K resolution */
export function upgradeToHighResUrl(url: string | null | undefined): string {
  if (!url || typeof url !== "string") return "";
  const clean = url.trim();

  try {
    if (clean.includes("images.unsplash.com")) {
      const parsed = new URL(clean);
      parsed.searchParams.set("w", "2560");
      parsed.searchParams.set("q", "95");
      parsed.searchParams.set("auto", "format");
      parsed.searchParams.set("fit", "crop");
      return parsed.toString();
    }

    if (
      clean.includes("googleusercontent.com") ||
      clean.includes("ggpht.com") ||
      clean.includes("bp.blogspot.com")
    ) {
      return clean.replace(/=s\d+(-c)?/i, "=s2560").replace(/=w\d+(-h\d+)?/i, "=w2560");
    }

    if (clean.includes("images.pexels.com")) {
      const parsed = new URL(clean);
      parsed.searchParams.set("w", "2560");
      parsed.searchParams.set("dpr", "2");
      parsed.searchParams.set("auto", "compress");
      parsed.searchParams.set("cs", "tinysrgb");
      return parsed.toString();
    }

    if (clean.includes("res.cloudinary.com") && clean.includes("/upload/")) {
      return clean.replace(/\/upload\/(?:[a-zA-Z0-9_,]+)?\//, "/upload/w_2560,q_auto:best,f_auto/");
    }

    if (clean.includes("i.imgur.com")) {
      return clean.replace(/([a-zA-Z0-9]{5,})(s|m|l|t|h)(\.(jpg|jpeg|png|webp))/i, "$1$3");
    }

    if (clean.includes("upload.wikimedia.org") && clean.includes("/thumb/")) {
      const unthumb = clean.replace("/thumb/", "/");
      const lastSlash = unthumb.lastIndexOf("/");
      if (lastSlash > 0) return unthumb.substring(0, lastSlash);
    }

    if (/-\d{2,4}x\d{2,4}\.(jpe?g|png|webp)$/i.test(clean)) {
      return clean.replace(/-\d{2,4}x\d{2,4}\.(jpe?g|png|webp)$/i, ".$1");
    }
  } catch {}

  return clean;
}
