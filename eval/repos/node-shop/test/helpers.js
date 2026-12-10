import { createApp } from "../src/index.js";

/** An app with two products, one standard US customer and one VIP EU customer. Wednesday 2026-03-04 by default. */
export function seededApp({ now = "2026-03-04T10:00:00Z" } = {}) {
  const app = createApp({ clock: () => new Date(now) });
  app.repos.products.add({ sku: "mug", name: "Mug", price: 12.5, weightKg: 0.4 });
  app.repos.products.add({ sku: "lamp", name: "Lamp", price: 40, weightKg: 2 });
  app.repos.stock.set("mug", 20);
  app.repos.stock.set("lamp", 8);
  app.repos.customers.add({ id: "c1", name: "Ada", region: "US" });
  app.repos.customers.add({ id: "c2", name: "Bo", region: "EU", tier: "vip" });
  return app;
}
