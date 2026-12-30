import express from 'express';

/** Every endpoint mountApiRoutes() mounts, as { method, path, layers }, in the order Express tries them. */
export function mountedRoutes(mountApiRoutes) {
  const routes = [];
  mountApiRoutes({
    use(prefix, ...handlers) {
      for (const router of handlers) {
        for (const { route } of router.stack || []) {
          if (!route) continue;
          for (const path of [].concat(route.path)) {
            for (const method of Object.keys(route.methods)) {
              routes.push({ method: method.toUpperCase(), path: `${prefix}${path === '/' ? '' : path}`, layers: route.stack });
            }
          }
        }
      }
    },
  });
  return routes;
}

/** The real app with its real guards, but each endpoint's own handler replaced by one that names the route it reached. */
export function stubbedApp(mountApiRoutes) {
  for (const { method, path, layers } of mountedRoutes(mountApiRoutes)) {
    layers.at(-1).handle = (_req, res) => res.status(200).end(`reached ${method} ${path}`);
  }
  const app = express();
  mountApiRoutes(app);
  return app;
}

export const samplePath = path => path.replace(/:(\w+)/g, '1');
