function matchPath(pattern, path) {
  const p = pattern.split("/");
  const a = path.split("/");
  if (p.length !== a.length) return null;
  const params = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(":")) params[p[i].slice(1)] = decodeURIComponent(a[i]);
    else if (p[i] !== a[i]) return null;
  }
  return params;
}

export function createRouter(routes) {
  return {
    handle(method, path, body) {
      for (const [m, pattern, handler] of routes) {
        if (m !== method) continue;
        const params = matchPath(pattern, path);
        if (params) {
          try {
            return handler({ params, body });
          } catch (err) {
            return { status: 400, body: { error: err.message } };
          }
        }
      }
      return { status: 404, body: { error: "Not found" } };
    },
  };
}
