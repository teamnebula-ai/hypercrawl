import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import type { PlaywrightProxy } from "@hypercrawl/core";

export interface AuthenticatedProxyForwarder {
  proxy: PlaywrightProxy;
  close(): Promise<void>;
}

type UpstreamRequest = typeof http.request;

function requestFor(protocol: string): UpstreamRequest {
  if (protocol === "http:") return http.request;
  if (protocol === "https:") return https.request;
  throw new Error("persistent-browser proxy forwarding supports HTTP and HTTPS proxies only");
}

function writeBadGateway(socket: Duplex): void {
  if (socket.destroyed) return;
  socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
}

/**
 * Hide upstream proxy credentials behind a loopback-only forwarding proxy.
 *
 * Chromium proxy authentication is implemented by Playwright on its private CDP
 * connection. A second client attached through connectOverCDP does not inherit
 * those credentials. Giving Chromium this credential-free local endpoint keeps
 * authentication independent of whichever CDP client drives the persistent profile.
 */
export async function startAuthenticatedProxyForwarder(
  proxy: PlaywrightProxy,
): Promise<AuthenticatedProxyForwarder> {
  if (!proxy.username) throw new Error("authenticated proxy forwarding requires a username");

  const upstream = new URL(proxy.server);
  const requestUpstream = requestFor(upstream.protocol);
  const authorization = `Basic ${Buffer.from(
    `${proxy.username}:${proxy.password ?? ""}`,
  ).toString("base64")}`;
  const sockets = new Set<Duplex>();

  const server = http.createServer((request, response) => {
    const headers: http.OutgoingHttpHeaders = {
      ...request.headers,
      "proxy-authorization": authorization,
    };
    delete headers["proxy-connection"];
    const outgoing = requestUpstream({
      hostname: upstream.hostname,
      port: upstream.port,
      method: request.method,
      path: request.url,
      headers,
    });
    outgoing.once("response", (upstreamResponse) => {
      response.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.statusMessage,
        upstreamResponse.headers,
      );
      upstreamResponse.pipe(response);
    });
    outgoing.once("error", () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    request.pipe(outgoing);
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
  });

  server.on("connect", (request, clientSocket, clientHead) => {
    clientSocket.on("error", () => clientSocket.destroy());
    const target = request.url;
    if (!target) {
      writeBadGateway(clientSocket);
      return;
    }

    const outgoing = requestUpstream({
      hostname: upstream.hostname,
      port: upstream.port,
      method: "CONNECT",
      path: target,
      headers: {
        host: target,
        "proxy-authorization": authorization,
      },
    });
    outgoing.once("connect", (upstreamResponse, upstreamSocket, upstreamHead) => {
      upstreamSocket.on("error", () => {
        upstreamSocket.destroy();
        clientSocket.destroy();
      });
      clientSocket.once("close", () => upstreamSocket.destroy());
      if ((upstreamResponse.statusCode ?? 500) < 200 || upstreamResponse.statusCode! >= 300) {
        upstreamSocket.destroy();
        writeBadGateway(clientSocket);
        return;
      }

      sockets.add(upstreamSocket);
      upstreamSocket.once("close", () => sockets.delete(upstreamSocket));
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (upstreamHead.length) clientSocket.write(upstreamHead);
      if (clientHead.length) upstreamSocket.write(clientHead);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });
    outgoing.once("error", () => writeBadGateway(clientSocket));
    outgoing.end();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("authenticated proxy forwarder did not open a TCP listener");
  }

  let closePromise: Promise<void> | undefined;
  return {
    proxy: { server: `http://127.0.0.1:${address.port}` },
    close: () => {
      closePromise ??= new Promise<void>((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        server.close((error) => (error ? reject(error) : resolve()));
      });
      return closePromise;
    },
  };
}
