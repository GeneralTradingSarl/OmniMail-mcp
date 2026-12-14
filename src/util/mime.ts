import nodemailer from "nodemailer";
import type { DraftInput } from "../types.js";
import { formatAddress } from "./addr.js";

/** Build an RFC 5322 message (no network) for a draft, with threading headers. */
export async function buildMime(fromEmail: string, d: DraftInput): Promise<Buffer> {
  const t = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "windows" });
  const info: any = await t.sendMail({
    from: fromEmail,
    to: d.to.map(formatAddress),
    cc: d.cc.length ? d.cc.map(formatAddress) : undefined,
    subject: d.subject,
    text: d.bodyText,
    inReplyTo: d.inReplyTo ? `<${d.inReplyTo}>` : undefined,
    references: d.references?.length ? d.references.map((r) => `<${r}>`) : undefined,
  });
  return info.message as Buffer;
}

export function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64url(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}
