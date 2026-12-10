import { createStore } from "./repo/memoryStore.js";
import { createProductRepo } from "./repo/productRepo.js";
import { createCustomerRepo } from "./repo/customerRepo.js";
import { createOrderRepo } from "./repo/orderRepo.js";
import { createStockRepo } from "./repo/stockRepo.js";
import { createInventoryService } from "./services/inventoryService.js";
import { createNotifier } from "./services/notifier.js";
import { createOrderService } from "./services/orderService.js";
import { createRouter } from "./http/router.js";
import { healthHandler } from "./http/handlers/health.js";
import { createOrderHandlers } from "./http/handlers/orders.js";
import { createProductHandlers } from "./http/handlers/products.js";

export function createApp({ clock = () => new Date() } = {}) {
  const products = createProductRepo(createStore());
  const customers = createCustomerRepo(createStore());
  const orders = createOrderRepo(createStore());
  const stock = createStockRepo(createStore());
  const notifier = createNotifier();
  const inventory = createInventoryService({ stock });
  const orderService = createOrderService({ products, customers, orders, inventory, notifier, clock });

  const orderHandlers = createOrderHandlers({ orderService, orders });
  const productHandlers = createProductHandlers({ products, stock });
  const router = createRouter([
    ["GET", "/health", healthHandler],
    ["GET", "/products", productHandlers.list],
    ["POST", "/products", productHandlers.create],
    ["POST", "/orders", orderHandlers.create],
    ["GET", "/orders/:id", orderHandlers.get],
  ]);

  return { router, repos: { products, customers, orders, stock }, services: { orderService, inventory, notifier } };
}
