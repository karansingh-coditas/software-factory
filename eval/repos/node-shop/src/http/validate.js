export function requireFields(body, fields) {
  const missing = fields.filter((f) => body?.[f] === undefined);
  if (missing.length) throw new Error(`Missing fields: ${missing.join(", ")}`);
}
