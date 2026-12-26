interface PagesEnv {
  APP_ENV?: string;
  API?: Fetcher;
  API_ORIGIN?: string;
}

export const onRequest: PagesFunction<PagesEnv> = async (context) => {
  const url = new URL(context.request.url);
  if (context.env.API) {
    return context.env.API.fetch(context.request);
  }
  if (context.env.APP_ENV === 'staging') {
    return new Response('Staging service unavailable', { status: 503 });
  }
  const targetOrigin = (context.env.API_ORIGIN || 'http://127.0.0.1:8787').replace(/\/$/, '');
  const upstreamUrl = `${targetOrigin}${url.pathname}${url.search}`;
  const req = new Request(upstreamUrl, {
    method: context.request.method,
    headers: context.request.headers,
    body: context.request.method === 'GET' || context.request.method === 'HEAD' ? undefined : context.request.body,
  });
  return fetch(req);
};
