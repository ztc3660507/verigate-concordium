import type { z } from "zod";

export function pack(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString("base64");
}

export function unpack<T>(encoded: string, schema: z.ZodType<T>): T {
  if (encoded.length > 8192 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(encoded)) throw new Error("Malformed proof header");
  return schema.parse(JSON.parse(Buffer.from(encoded, "base64").toString("utf8")));
}
