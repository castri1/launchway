import { describe, expect, it } from "vitest";
import { ALLOWED_ORIGINS_VARIABLE, allowedOrigins, corsHeaders } from "./cors.ts";

const allowed = ["https://backoffice.example.com", "https://partners.example.com"];

describe("corsHeaders", () => {
  it("returns the origin only when it is allowed, and Vary: Origin always", () => {
    expect(corsHeaders("https://partners.example.com", allowed)).toEqual({
      "Access-Control-Allow-Origin": "https://partners.example.com",
      Vary: "Origin",
    });
    // The response still depends on the origin: a cache must not reuse it for an allowed site.
    expect(corsHeaders("https://evil.example.com", allowed)).toEqual({ Vary: "Origin" });
    expect(corsHeaders("https://partners.example.com.evil.com", allowed)).toEqual({
      Vary: "Origin",
    });
    expect(corsHeaders(undefined, allowed)).toEqual({ Vary: "Origin" });
    expect(corsHeaders("https://partners.example.com", [])).toEqual({ Vary: "Origin" });
  });

  it("reads the allowed origins from ALLOWED_ORIGINS by default", () => {
    const previous = process.env[ALLOWED_ORIGINS_VARIABLE];
    process.env[ALLOWED_ORIGINS_VARIABLE] = allowed.join(",");
    try {
      expect(corsHeaders("https://backoffice.example.com")).toHaveProperty(
        "Access-Control-Allow-Origin",
        "https://backoffice.example.com",
      );
    } finally {
      if (previous === undefined) delete process.env[ALLOWED_ORIGINS_VARIABLE];
      else process.env[ALLOWED_ORIGINS_VARIABLE] = previous;
    }
  });
});

describe("allowedOrigins", () => {
  it("splits the comma-separated list and ignores empty values", () => {
    expect(
      allowedOrigins({
        [ALLOWED_ORIGINS_VARIABLE]: " https://a.example.com, ,https://b.example.com",
      }),
    ).toEqual(["https://a.example.com", "https://b.example.com"]);
    expect(allowedOrigins({ [ALLOWED_ORIGINS_VARIABLE]: "" })).toEqual([]);
    expect(allowedOrigins({})).toEqual([]);
  });
});
