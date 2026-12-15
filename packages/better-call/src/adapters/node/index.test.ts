import type { Server } from "node:http";
import { Agent, createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import supertest from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEndpoint, createRouter } from "../../index";
import { toNodeHandler } from "./index";

type ClientResponse = {
	status: number;
	body: string;
};

const OVERSIZE_JSON_HEADERS = {
	"content-type": "application/json",
	"content-length": "100",
};

const request = (
	port: number,
	options: {
		method?: string;
		path?: string;
		headers?: Record<string, string>;
		agent?: Agent;
		body?: string;
		end?: boolean;
	} = {},
): Promise<ClientResponse> =>
	new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				host: "127.0.0.1",
				port,
				path: options.path ?? "/ok",
				method: options.method ?? "GET",
				headers: options.headers,
				agent: options.agent,
				timeout: 2000,
			},
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					body += chunk;
				});
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
			},
		);
		req.on("timeout", () => req.destroy(new Error("no response")));
		req.on("error", reject);
		if (options.body !== undefined) {
			req.write(options.body);
		}
		if (options.end !== false) {
			req.end();
		}
	});

async function postUnfinishedThenGet(
	port: number,
	headers: Record<string, string>,
	body: string,
) {
	const agent = new Agent({ keepAlive: true, maxSockets: 1 });
	try {
		const posted = await request(port, {
			method: "POST",
			path: "/post",
			agent,
			headers,
			body,
			end: false,
		});
		const followUp = await request(port, { agent });
		return { posted, followUp };
	} finally {
		agent.destroy();
	}
}

const createPostEndpoint = (options: { cloneRequest?: boolean } = {}) =>
	createEndpoint(
		"/post",
		{ method: "POST", ...options },
		async (ctx) => ctx.body,
	);

const createOkEndpoint = () =>
	createEndpoint("/ok", { method: "GET" }, async (ctx) => ({
		ok: true,
		url: ctx.request?.url ?? null,
	}));

describe("toNodeHandler on a plain node:http server", () => {
	const servers: Server[] = [];
	const unhandled = vi.fn();
	const ok = createOkEndpoint();

	const listen = async (handler: ReturnType<typeof toNodeHandler>) => {
		const server = createServer(handler);
		servers.push(server);
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		process.on("unhandledRejection", unhandled);
		return (server.address() as AddressInfo).port;
	};

	afterEach(async () => {
		process.off("unhandledRejection", unhandled);
		unhandled.mockClear();
		await Promise.all(
			servers
				.splice(0)
				.map((server) => new Promise((resolve) => server.close(resolve))),
		);
	});

	it("answers 500 and keeps serving when onRequest throws", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		let calls = 0;
		const router = createRouter(
			{ ok },
			{
				onRequest() {
					if (calls++ === 0) throw new Error("onRequest failed");
				},
			},
		);
		const port = await listen(toNodeHandler(router.handler));

		const failed = await request(port);
		expect(failed.status).toBe(500);
		expect(failed.body).toBe("");
		expect((await request(port)).status).toBe(200);
		expect(unhandled).not.toHaveBeenCalled();
		log.mockRestore();
	});

	it("answers 500 and keeps serving when onResponse throws", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		let calls = 0;
		const router = createRouter(
			{ ok },
			{
				onResponse() {
					if (calls++ === 0) throw new Error("onResponse failed");
				},
			},
		);
		const port = await listen(toNodeHandler(router.handler));

		const failed = await request(port);
		expect(failed.status).toBe(500);
		expect(failed.body).toBe("");
		expect((await request(port)).status).toBe(200);
		expect(unhandled).not.toHaveBeenCalled();
		log.mockRestore();
	});

	it("answers 500 and keeps serving when throwError rejects the router handler", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		let calls = 0;
		const endpoint = createEndpoint("/ok", { method: "GET" }, async () => {
			if (calls++ === 0) throw new Error("endpoint boom");
			return { ok: true };
		});
		const router = createRouter({ endpoint }, { throwError: true });
		const port = await listen(toNodeHandler(router.handler));

		const failed = await request(port);
		expect(failed.status).toBe(500);
		expect(failed.body).toBe("");
		expect((await request(port)).status).toBe(200);
		expect(unhandled).not.toHaveBeenCalled();
		log.mockRestore();
	});

	it("answers 400 to a malformed Host header and keeps serving", async () => {
		const port = await listen(toNodeHandler(createRouter({ ok }).handler));

		const failed = await request(port, { headers: { host: "[" } });
		expect(failed.status).toBe(400);
		expect(failed.body).toBe("");
		expect((await request(port)).status).toBe(200);
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("falls back to socket encryption for an invalid X-Forwarded-Proto header and keeps serving", async () => {
		const port = await listen(toNodeHandler(createRouter({ ok }).handler));

		const res = await request(port, {
			headers: { "x-forwarded-proto": "ht tp" },
		});
		expect(res.status).toBe(200);
		expect(JSON.parse(res.body).url).toMatch(/^http:\/\//);
		expect((await request(port)).status).toBe(200);
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("answers 400 to the TRACE method and keeps serving", async () => {
		const port = await listen(toNodeHandler(createRouter({ ok }).handler));

		const failed = await request(port, { method: "TRACE" });
		expect(failed.status).toBe(400);
		expect(failed.body).toBe("");
		expect((await request(port)).status).toBe(200);
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("uses the first valid scheme from a multi-valued X-Forwarded-Proto header", async () => {
		const port = await listen(toNodeHandler(createRouter({ ok }).handler));

		const res = await request(port, {
			headers: { "x-forwarded-proto": "https, http" },
		});
		expect(res.status).toBe(200);
		expect(JSON.parse(res.body).url).toMatch(/^https:\/\//);
		expect((await request(port)).status).toBe(200);
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("closes the connection after 413 so keep-alive is not stalled", async () => {
		const router = createRouter(
			{ endpoint: createPostEndpoint(), ok },
			{ maxBodyBytes: 10 },
		);
		const port = await listen(toNodeHandler(router.handler));
		const { posted, followUp } = await postUnfinishedThenGet(
			port,
			OVERSIZE_JSON_HEADERS,
			"{",
		);

		expect(posted.status).toBe(413);
		expect(JSON.parse(posted.body).code).toBe("PAYLOAD_TOO_LARGE");
		expect(followUp.status).toBe(200);
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("closes the connection after 413 for a chunked body over the cap", async () => {
		const router = createRouter(
			{ endpoint: createPostEndpoint(), ok },
			{ maxBodyBytes: 10 },
		);
		const port = await listen(toNodeHandler(router.handler));
		const { posted, followUp } = await postUnfinishedThenGet(
			port,
			{
				"content-type": "application/json",
				"transfer-encoding": "chunked",
			},
			JSON.stringify({ name: "abcdefghij" }),
		);

		expect(posted.status).toBe(413);
		expect(JSON.parse(posted.body).code).toBe("PAYLOAD_TOO_LARGE");
		expect(followUp.status).toBe(200);
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("closes the connection after 413 when Content-Length is over the cap and Content-Type is missing", async () => {
		const router = createRouter(
			{ endpoint: createPostEndpoint(), ok },
			{ maxBodyBytes: 10 },
		);
		const port = await listen(toNodeHandler(router.handler));
		const { posted, followUp } = await postUnfinishedThenGet(
			port,
			{ "content-length": "100" },
			"{",
		);

		expect(posted.status).toBe(413);
		expect(followUp.status).toBe(200);
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("closes the connection after 413 when cloneRequest tees the body", async () => {
		const router = createRouter(
			{ endpoint: createPostEndpoint({ cloneRequest: true }), ok },
			{ maxBodyBytes: 10 },
		);
		const port = await listen(toNodeHandler(router.handler));
		const { posted, followUp } = await postUnfinishedThenGet(
			port,
			OVERSIZE_JSON_HEADERS,
			"{",
		);

		expect(posted.status).toBe(413);
		expect(followUp.status).toBe(200);
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("closes the connection after 413 when cloneRequest tees a chunked body", async () => {
		const router = createRouter(
			{ endpoint: createPostEndpoint({ cloneRequest: true }), ok },
			{ maxBodyBytes: 10 },
		);
		const port = await listen(toNodeHandler(router.handler));
		const { posted, followUp } = await postUnfinishedThenGet(
			port,
			{
				"content-type": "application/json",
				"transfer-encoding": "chunked",
			},
			JSON.stringify({ name: "abcdefghij" }),
		);

		expect(posted.status).toBe(413);
		expect(JSON.parse(posted.body).code).toBe("PAYLOAD_TOO_LARGE");
		expect(followUp.status).toBe(200);
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("closes the connection when onError remaps a cloned 413", async () => {
		const router = createRouter(
			{ endpoint: createPostEndpoint({ cloneRequest: true }), ok },
			{
				maxBodyBytes: 10,
				onError: () => new Response("nope", { status: 503 }),
			},
		);
		const port = await listen(toNodeHandler(router.handler));
		const { posted, followUp } = await postUnfinishedThenGet(
			port,
			OVERSIZE_JSON_HEADERS,
			"{",
		);

		expect(posted.status).toBe(503);
		expect(followUp.status).toBe(200);
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("closes the connection after a throwError rejection on an oversized body", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const router = createRouter(
			{ endpoint: createPostEndpoint(), ok },
			{ maxBodyBytes: 10, throwError: true },
		);
		const port = await listen(toNodeHandler(router.handler));
		const { posted, followUp } = await postUnfinishedThenGet(
			port,
			OVERSIZE_JSON_HEADERS,
			"{",
		);

		expect(posted.status).toBe(500);
		expect(followUp.status).toBe(200);
		expect(unhandled).not.toHaveBeenCalled();
		log.mockRestore();
	});

	it("destroys the response without ERR_HTTP_HEADERS_SENT if a failure happens after headers were sent", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		let calls = 0;
		const port = await listen(
			toNodeHandler(async () => {
				if (calls++ === 0) {
					const response = new Response("ok");
					Object.defineProperty(response, "body", {
						value: {
							locked: false,
							getReader() {
								throw new Error("stream setup failed");
							},
						},
					});
					return response;
				}
				return new Response("ok");
			}),
		);

		await expect(request(port)).rejects.toThrow();
		expect(log).toHaveBeenCalledTimes(1);
		expect(String(log.mock.calls[0]?.[1])).not.toContain(
			"ERR_HTTP_HEADERS_SENT",
		);
		expect((await request(port)).status).toBe(200);
		expect(unhandled).not.toHaveBeenCalled();
		log.mockRestore();
	});
});

describe("toNodeHandler with next callback", () => {
	it("forwards a throwError rejection to a plain next callback without unhandledRejection", async () => {
		const error = new Error("endpoint boom");
		const endpoint = createEndpoint("/ok", { method: "GET" }, async () => {
			throw error;
		});
		const router = createRouter({ endpoint }, { throwError: true });
		const nodeHandler = toNodeHandler(router.handler);
		const unhandled = vi.fn();
		const seen = vi.fn();

		const server = createServer((req, res) => {
			void nodeHandler(req, res, (err) => {
				seen(err);
				res.writeHead(502).end("forwarded");
			});
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		process.on("unhandledRejection", unhandled);
		try {
			const port = (server.address() as AddressInfo).port;
			const response = await request(port);
			expect(response.status).toBe(502);
			expect(response.body).toBe("forwarded");
			expect(seen).toHaveBeenCalledExactlyOnceWith(error);
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off("unhandledRejection", unhandled);
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it("passes a throwError rejection to Express next()", async () => {
		const error = new Error("endpoint boom");
		const endpoint = createEndpoint("/ok", { method: "GET" }, async () => {
			throw error;
		});
		const router = createRouter({ endpoint }, { throwError: true });
		const app = express();
		app.use(toNodeHandler(router.handler));
		const seen = vi.fn();
		app.use(
			(
				received: unknown,
				_req: express.Request,
				res: express.Response,
				_next: express.NextFunction,
			) => {
				seen(received);
				res.status(503).send("from express");
			},
		);

		const response = await supertest(app).get("/ok").expect(503);
		expect(response.text).toBe("from express");
		expect(seen).toHaveBeenCalledExactlyOnceWith(error);
	});

	it("closes the connection after forwarding an oversized throwError rejection to next", async () => {
		const ok = createOkEndpoint();
		const router = createRouter(
			{ endpoint: createPostEndpoint(), ok },
			{ maxBodyBytes: 10, throwError: true },
		);
		const nodeHandler = toNodeHandler(router.handler);
		const unhandled = vi.fn();
		const seen = vi.fn();

		const server = createServer((req, res) => {
			void nodeHandler(req, res, (err) => {
				seen(err);
				res.writeHead(502).end("forwarded");
			});
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		process.on("unhandledRejection", unhandled);
		try {
			const port = (server.address() as AddressInfo).port;
			const { posted, followUp } = await postUnfinishedThenGet(
				port,
				OVERSIZE_JSON_HEADERS,
				"{",
			);
			expect(posted.status).toBe(502);
			expect(posted.body).toBe("forwarded");
			expect(seen).toHaveBeenCalledOnce();
			expect(followUp.status).toBe(200);
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off("unhandledRejection", unhandled);
			await new Promise((resolve) => server.close(resolve));
		}
	});
});
