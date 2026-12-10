export const REGIONS = ["US", "EU", "UK"];

export function createCustomer({ id, name, region = "US", tier = "standard" }) {
  if (!id) throw new Error("Customer id is required");
  if (!REGIONS.includes(region)) throw new Error(`Unsupported region ${region}`);
  return { id, name: name ?? id, region, tier };
}

export function isVip(customer) {
  return customer.tier === "vip";
}
