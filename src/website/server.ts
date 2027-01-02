import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";

import type { Guild, GuildMember } from "discord.js";

import { CLIENT } from "../client/client.ts";
import { getAccess } from "./access.ts";
import { runAction } from "./actions.ts";
import { Auth, MEMBER_PAGES, type MemberPage } from "./auth.ts";
import { getApplicationSettings, getBlacklist, getBlacklistForMembers } from "./blacklist.ts";
import { ActionError } from "./context.ts";
import { getLog } from "./log.ts";
import { getPerson, searchPeople } from "./people.ts";
import { SettingError } from "./settings.ts";
import { getAway, getState } from "./state.ts";
import { getStatistics, getTimes } from "./statistics.ts";

const MAX_BODY = 20_000;
const FILES: Record<string, [file: string, type: string]> = {
	"/": ["index.html", "text/html; charset=utf-8"],
	"/times": ["times.html", "text/html; charset=utf-8"],
	"/times.js": ["times.js", "text/javascript; charset=utf-8"],
	"/blacklist": ["blacklist.html", "text/html; charset=utf-8"],
	"/blacklist.js": ["blacklist.js", "text/javascript; charset=utf-8"],
	"/blacklist-view.js": ["blacklist-view.js", "text/javascript; charset=utf-8"],
	"/member-page.js": ["member-page.js", "text/javascript; charset=utf-8"],
	"/shared.js": ["shared.js", "text/javascript; charset=utf-8"],
	"/app.js": ["app.js", "text/javascript; charset=utf-8"],
	"/style.css": ["style.css", "text/css; charset=utf-8"],
};

/** What each admin page needs besides the queues. Only loaded while that page is open. */
const PAGES: Record<string, (guild: Guild, params: URLSearchParams, viewer: GuildMember) => unknown> = {
	"/api/blacklist": (guild, _, viewer) => getBlacklist(guild, viewer),
	"/api/applications": (guild, _, viewer) => getApplicationSettings(guild, viewer),
	"/api/away": getAway,
	"/api/access": getAccess,
	"/api/statistics": getStatistics,
	"/api/log": getLog,
	"/api/person": (guild, params) => getPerson(guild, params.get("id")),
	"/api/people": (guild, params) => searchPeople(guild, params.get("search")),
};

/** What the pages for members need. Nothing here may have names of people in the server. */
const MEMBER_DATA: Record<string, [page: MemberPage, get: (guild: Guild, params: URLSearchParams) => object]> = {
	"/api/members/times": ["/times", getTimes],
	"/api/members/blacklist": ["/blacklist", getBlacklistForMembers],
};

class HttpError extends Error {
	constructor(public status: number, message: string) {
		super(message);
	}
}

/** The admin website. It runs inside the bot, and only if WEBSITE_URL and DISCORD_CLIENT_SECRET are set. */
export namespace Website {
	export function start(): http.Server | undefined {
		const { WEBSITE_URL, DISCORD_CLIENT_SECRET, PORT } = process.env;
		if (!WEBSITE_URL && !DISCORD_CLIENT_SECRET) return;
		if (!WEBSITE_URL || !DISCORD_CLIENT_SECRET) {
			console.error(`The website is off, because ${WEBSITE_URL ? "DISCORD_CLIENT_SECRET" : "WEBSITE_URL"} isn't set.`);
			return;
		}
		let url: URL;
		try {
			url = new URL(WEBSITE_URL);
		}
		catch {
			console.error("The website is off, because WEBSITE_URL isn't a full address like http://localhost:3000");
			return;
		}

		const isLocal = url.hostname === "localhost";
		if (!isLocal && url.protocol !== "https:") {
			console.error("The website is off, because WEBSITE_URL has to start with https:// unless it's localhost.");
			return;
		}
		const baseUrl = url.origin;
		const server = http.createServer((req, res) => {
			handle(req, res, baseUrl).catch(error => fail(res, error));
		});
		// A problem with the website should never stop the bot
		server.on("error", error => console.error(`The website stopped working: ${error.message}`));
		const port = Number(PORT || url.port || 3000);
		// On your own computer, only that computer can open it
		server.listen(port, isLocal ? "localhost" : undefined, () => console.log(`Website running at ${baseUrl}`));
		return server;
	}

	async function handle(req: IncomingMessage, res: ServerResponse, baseUrl: string) {
		const { pathname, searchParams } = new URL(req.url, baseUrl);
		const secure = baseUrl.startsWith("https:") ? "; Secure" : "";
		const cookie = (name: string, value: string, maxAge: number) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
		const cookies = readCookies(req);

		res.setHeader("Content-Security-Policy",
			"default-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; " +
			"connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
		res.setHeader("X-Content-Type-Options", "nosniff");
		res.setHeader("Referrer-Policy", "no-referrer");
		res.setHeader("Cache-Control", "no-store");

		if (req.method === "GET") {
			if (Object.hasOwn(FILES, pathname)) {
				const [file, type] = FILES[pathname];
				res.writeHead(200, { "Content-Type": type }).end(fs.readFileSync(new URL(`./public/${file}`, import.meta.url)));
				return;
			}
			if (pathname === "/login") {
				const { state, url } = Auth.startLogin(baseUrl, MEMBER_PAGES.find(page => page === `/${searchParams.get("page")}`) ?? "/");
				res.writeHead(302, { "Set-Cookie": cookie("login", state, 600), Location: url }).end();
				return;
			}
			if (pathname === "/auth/callback") {
				let token: string;
				let page = Auth.getLoginPage(searchParams.get("state"));
				let problem = "access";
				try {
					({ token, page } = await Auth.finishLogin(baseUrl, searchParams.get("code"), searchParams.get("state"), cookies.login));
				}
				catch (error) {
					console.error("Website login failed:", (error as Error).message);
					problem = "login";
				}
				res.writeHead(302, {
					"Set-Cookie": token ? [cookie("session", token, 7 * 24 * 60 * 60), cookie("login", "", 0)] : cookie("login", "", 0),
					Location: token ? page : `${page}?problem=${problem}`,
				}).end();
				return;
			}
			if (pathname === "/api/state") {
				const { guild, admin, guilds } = await authorize(cookies.session, false);
				sendJson(res, 200, await getState(guild, admin, guilds));
				return;
			}
			if (Object.hasOwn(MEMBER_DATA, pathname)) {
				const [page, getData] = MEMBER_DATA[pathname];
				const { guild, isAdmin, pages } = await authorizeMember(cookies.session, page);
				sendJson(res, 200, { ...getData(guild, searchParams), server: guild.name, isAdmin, pages });
				return;
			}
			if (Object.hasOwn(PAGES, pathname)) {
				const { guild, admin } = await authorize(cookies.session, false);
				sendJson(res, 200, await PAGES[pathname](guild, searchParams, admin));
				return;
			}
		}
		if (req.method === "POST" && pathname.startsWith("/api/")) {
			// Stops other websites from using an admin's login
			if (req.headers.origin !== baseUrl) throw new HttpError(403, `Open the website at ${baseUrl}`);
			const body = await readBody(req);
			if (pathname === "/api/logout") {
				Auth.logout(cookies.session);
				res.setHeader("Set-Cookie", cookie("session", "", 0));
				sendJson(res, 200, {});
				return;
			}
			if (pathname === "/api/action") {
				const { guild, admin } = await authorize(cookies.session, true);
				sendJson(res, 200, await runAction(guild, admin, body));
				return;
			}
			if (pathname === "/api/server") {
				const session = Auth.getSession(cookies.session);
				if (!session) throw new HttpError(401, "Log in first.");
				const guild = (await Auth.getAdminGuilds(session.userId)).find(guild => guild.id === body.id);
				if (!guild) throw new HttpError(403, "You aren't an admin there.");
				session.guildId = guild.id;
				sendJson(res, 200, {});
				return;
			}
		}
		throw new HttpError(404, "Not found");
	}

	// Which servers someone runs is only looked up now and then, because it's one request per server
	const serverLists = new Map<string, { guilds: { id: string, name: string }[], time: number }>();

	async function authorize(token: string, fresh: boolean) {
		const session = Auth.getSession(token);
		if (!session) throw new HttpError(401, "Log in first.");
		const guild = CLIENT.guilds.cache.get(session.guildId);
		const admin = guild && await Auth.getAdmin(guild, session.userId, fresh);
		if (!admin) {
			if (!guild || !(await Auth.getMemberPages(guild, session.userId, fresh)).length) Auth.logout(token);
			throw new HttpError(401, "You aren't an admin any more.");
		}
		let list = serverLists.get(session.userId);
		if (!list || Date.now() - list.time > 10 * 60_000) {
			list = { guilds: (await Auth.getAdminGuilds(session.userId)).map(({ id, name }) => ({ id, name })), time: Date.now() };
			serverLists.set(session.userId, list);
		}
		return { guild, admin, guilds: list.guilds };
	}

	/** Only for the pages for members. Everything else goes through `authorize`, which is for admins. */
	async function authorizeMember(token: string, page: MemberPage) {
		const session = Auth.getSession(token);
		if (!session) throw new HttpError(401, "Log in first.");
		const guild = CLIENT.guilds.cache.get(session.guildId);
		const pages = guild ? await Auth.getMemberPages(guild, session.userId, false) : [];
		if (!pages.includes(page)) {
			if (!pages.length) Auth.logout(token);
			throw new HttpError(401, "You don't have access any more.");
		}
		return { guild, pages, isAdmin: Boolean(await Auth.getAdmin(guild, session.userId, false)) };
	}

	function readCookies(req: IncomingMessage): Record<string, string> {
		return Object.fromEntries((req.headers.cookie ?? "").split(";").map(part => {
			const at = part.indexOf("=");
			return [part.substring(0, at).trim(), part.substring(at + 1).trim()];
		}));
	}

	async function readBody(req: IncomingMessage) {
		const chunks: Buffer[] = [];
		let length = 0;
		for await (const chunk of req) {
			length += chunk.length;
			if (length > MAX_BODY) throw new HttpError(413, "That's too much text.");
			chunks.push(chunk);
		}
		try {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			if (body && typeof body === "object") return body;
		}
		catch {
			// handled below
		}
		throw new HttpError(400, "I couldn't read that.");
	}

	function sendJson(res: ServerResponse, status: number, body: unknown) {
		res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
	}

	function fail(res: ServerResponse, error: Error) {
		if (res.headersSent) {
			res.end();
			return;
		}
		if (error instanceof HttpError) {
			sendJson(res, error.status, { error: error.message });
		}
		else if (error instanceof ActionError || error instanceof SettingError) {
			sendJson(res, 400, { error: error.message, group: (error as SettingError).group });
		}
		else {
			console.error("Website error:", error);
			sendJson(res, 500, { error: "Something went wrong. The bot's log has the details." });
		}
	}
}
