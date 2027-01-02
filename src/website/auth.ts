import { randomBytes } from "node:crypto";

import { type DiscordAPIError, type Guild, type GuildMember, type Snowflake } from "discord.js";

import { CLIENT } from "../client/client.ts";
import { Store } from "../db/store.ts";
import { AdminUtils } from "../utils/admin.utils.ts";
import { GuildBlacklistUtils } from "../utils/guild-blacklist.utils.ts";

const SESSION_MS = 7 * 24 * 60 * 60_000;
const LOGIN_MS = 10 * 60_000;
const RECHECK_MS = 30_000;

export interface Session {
	userId: Snowflake;
	guildId: Snowflake;
	expires: number;
}

/** The pages for members. Each one has its own role in the settings, and admins can open all of them. */
export const MEMBER_PAGES = ["/times", "/blacklist"] as const;
export type MemberPage = typeof MEMBER_PAGES[number];

/** Where a login goes back to: the admin site, or a page for members. */
export type LoginPage = "/" | MemberPage;

/**
 * "Log in with Discord". Discord only tells us who someone is. Whether they're an admin is up to the bot's own admin list,
 * and is checked again with Discord before every change, so losing the role takes effect right away.
 */
export namespace Auth {
	// Restarting the bot logs everyone out
	const sessions = new Map<string, Session>();
	const logins = new Map<string, { expires: number, page: LoginPage }>();
	const checked = new Map<string, { member: GuildMember, time: number }>();

	const redirectUri = (baseUrl: string) => `${baseUrl}/auth/callback`;

	export function startLogin(baseUrl: string, page: LoginPage) {
		const now = Date.now();
		logins.forEach(({ expires }, state) => { if (expires < now) logins.delete(state); });
		const state = randomBytes(24).toString("base64url");
		logins.set(state, { expires: now + LOGIN_MS, page });
		const url = new URL("https://discord.com/oauth2/authorize");
		url.search = new URLSearchParams({
			client_id: process.env.CLIENT_ID,
			response_type: "code",
			redirect_uri: redirectUri(baseUrl),
			scope: "identify",
			state,
		}).toString();
		return { state, url: url.toString() };
	}

	/** Which page a login was started from. */
	export function getLoginPage(state: string): LoginPage {
		return logins.get(state)?.page ?? "/";
	}

	/** Returns a session token and the page to open, or no token if this person doesn't have access. */
	export async function finishLogin(baseUrl: string, code: string, state: string, cookieState: string): Promise<{ token?: string, page: LoginPage }> {
		const login = logins.get(state);
		logins.delete(state);
		if (!code || !state || state !== cookieState || !(login?.expires > Date.now())) throw new Error("This login has expired");

		const userId = await fetchUserId(baseUrl, code);
		let { page } = login;
		let [guild] = await getAdminGuilds(userId);
		if (!guild) {
			// From the admin site, they're sent to a page they can open
			const found = await findMemberPage(userId, page === "/" ? [...MEMBER_PAGES] : [page]);
			if (!found) return { page };
			({ guild, page } = found);
		}

		const now = Date.now();
		sessions.forEach((session, token) => { if (session.expires < now) sessions.delete(token); });
		const token = randomBytes(32).toString("base64url");
		sessions.set(token, { userId, guildId: guild.id, expires: now + SESSION_MS });
		return { token, page };
	}

	async function fetchUserId(baseUrl: string, code: string): Promise<Snowflake> {
		const tokenResponse = await fetch("https://discord.com/api/v10/oauth2/token", {
			method: "POST",
			body: new URLSearchParams({
				client_id: process.env.CLIENT_ID,
				client_secret: process.env.DISCORD_CLIENT_SECRET,
				grant_type: "authorization_code",
				code,
				redirect_uri: redirectUri(baseUrl),
			}),
		});
		if (!tokenResponse.ok) throw new Error(`Discord refused the login (${tokenResponse.status}). Check DISCORD_CLIENT_SECRET`);
		const { access_token } = await tokenResponse.json() as { access_token: string };
		const userResponse = await fetch("https://discord.com/api/v10/users/@me", { headers: { Authorization: `Bearer ${access_token}` } });
		if (!userResponse.ok) throw new Error(`Discord didn't say who logged in (${userResponse.status})`);
		return (await userResponse.json() as { id: Snowflake }).id;
	}

	export async function getAdminGuilds(userId: Snowflake) {
		const guilds: Guild[] = [];
		for (const guild of CLIENT.guilds.cache.values()) {
			if (await getAdmin(guild, userId, true)) guilds.push(guild);
		}
		return guilds;
	}

	async function findMemberPage(userId: Snowflake, pages: MemberPage[]) {
		for (const guild of CLIENT.guilds.cache.values()) {
			const [page] = (await getMemberPages(guild, userId, true)).filter(page => pages.includes(page));
			if (page) return { guild, page };
		}
	}

	/** Returns the member if they're an admin right now. `fresh` asks Discord instead of using an answer from the last 30 seconds. */
	export async function getAdmin(guild: Guild, userId: Snowflake, fresh: boolean): Promise<GuildMember | undefined> {
		const member = await getMember(guild, userId, fresh);
		return member && AdminUtils.isAdmin(new Store(guild), member) ? member : undefined;
	}

	/** The pages for members that this person can open right now. */
	export async function getMemberPages(guild: Guild, userId: Snowflake, fresh: boolean): Promise<MemberPage[]> {
		const member = await getMember(guild, userId, fresh);
		if (!member) return [];
		const store = new Store(guild);
		const { timesRoleId } = store.dbGuild();
		const canOpen: Record<MemberPage, boolean> = {
			"/times": AdminUtils.isAdmin(store, member) || Boolean(timesRoleId && member.roles.cache.has(timesRoleId)),
			"/blacklist": GuildBlacklistUtils.canSeePage(store, member),
		};
		return MEMBER_PAGES.filter(page => canOpen[page]);
	}

	async function getMember(guild: Guild, userId: Snowflake, fresh: boolean): Promise<GuildMember | undefined> {
		const key = `${guild.id}:${userId}`;
		const known = checked.get(key);
		let member = known?.member;
		if (fresh || !known || Date.now() - known.time > RECHECK_MS) {
			// `force`, because the bot isn't told when someone's roles change
			try {
				member = await guild.members.fetch({ user: userId, force: true });
			}
			catch (error) {
				if ((error as DiscordAPIError).status !== 404) throw error; // Discord is having problems, which says nothing about them
				checked.delete(key);
				return;
			}
			checked.set(key, { member, time: Date.now() });
		}
		return member;
	}

	export function getSession(token: string): Session | undefined {
		const session = sessions.get(token);
		if (session && session.expires > Date.now()) return session;
	}

	export function logout(token: string) {
		sessions.delete(token);
	}
}
