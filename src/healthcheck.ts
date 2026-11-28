// Container health check: asks the running service for /healthz on loopback, over https when it speaks https.
// The certificate is not checked: the address is loopback and the name in it is the public one.
import http from "node:http";
import https from "node:https";

const port = Number(process.env.PORT ?? 8765);

function probe(lib: typeof http | typeof https): Promise<boolean> {
  return new Promise((resolve) => {
    const req = lib.get({ host: "127.0.0.1", port, path: "/healthz", timeout: 2500, ...(lib === https ? { rejectUnauthorized: false } : {}) }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
  });
}

process.exit((await probe(https)) || (await probe(http)) ? 0 : 1);
