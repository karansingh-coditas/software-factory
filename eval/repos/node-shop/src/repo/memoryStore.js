export function createStore() {
  const data = new Map();
  return {
    get: (key) => data.get(key),
    set: (key, value) => void data.set(key, value),
    has: (key) => data.has(key),
    delete: (key) => data.delete(key),
    values: () => [...data.values()],
  };
}
