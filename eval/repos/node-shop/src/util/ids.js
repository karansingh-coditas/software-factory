let counter = 0;

export function nextId(prefix) {
  counter += 1;
  return `${prefix}_${String(counter).padStart(5, "0")}`;
}
