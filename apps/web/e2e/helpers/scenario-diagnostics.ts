export const networkRequestLabel = (method: string, rawUrl: string): string => {
  const url = new URL(rawUrl);
  const path = url.pathname.replace(/(\/file-content)\/.*$/u, "$1");
  return `${method} ${url.origin}${path}`;
};

export const isNon2xxStatus = (status: number): boolean =>
  status < 200 || status >= 300;
