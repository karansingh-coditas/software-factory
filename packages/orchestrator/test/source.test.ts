import { describe, expect, it } from "vitest";
import { sourceName } from "../src/source.ts";

describe("sourceName", () => {
  it("names hosted and local repositories", () => {
    expect(sourceName("https://github.com/acme/shop.git")).toEqual({ name: "shop", owner: "acme" });
    expect(sourceName("git@github.com:acme/shop.git")).toEqual({ name: "shop", owner: "acme" });
    expect(sourceName("https://gitlab.com/group/sub/app")).toEqual({ name: "app", owner: "sub" });
    expect(sourceName("C:\\code\\shop\\")).toEqual({ name: "shop" });
    expect(sourceName("/home/me/shop")).toEqual({ name: "shop" });
  });
});
