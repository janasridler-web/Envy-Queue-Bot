import { DiscordAPIError, type Guild, type GuildMember, type Snowflake } from "discord.js";
import { and, eq } from "drizzle-orm";

import { CLIENT } from "../client/client.ts";
import { db } from "../db/db.ts";
import { APPLICATION_TABLE, type DbApplication, GUILD_TABLE } from "../db/schema.ts";
import { Store } from "../db/store.ts";
import { ApplicationStatus, LogType } from "../types/db.types.ts";
import { CustomError } from "./error.utils.ts";
import { GuildBlacklistUtils } from "./guild-blacklist.utils.ts";
import { WebsiteLogUtils } from "./website-log.utils.ts";

// discord.js doesn't know about these yet.
// https://github.com/discord/discord-api-docs/pull/8531
interface FormResponse {
	field_type: "TERMS" | "TEXT_INPUT" | "PARAGRAPH" | "MULTIPLE_CHOICE";
	label?: string;
	response?: string | number | boolean;
}

export interface JoinRequest {
	id: Snowflake;
	created_at: string;
	reviewed_at?: string | null;
	application_status: "STARTED" | "SUBMITTED" | "APPROVED" | "REJECTED" | null;
	guild_id: Snowflake;
	user_id: Snowflake;
	user?: { username: string } | null;
	form_responses?: FormResponse[] | null;
}

const PAGE_SIZE = 100;
const MAX_PAGES = 100;
const MAX_ANSWER = 200;
const REFRESH_MS = 10 * 60_000;
const DISCORD_EPOCH = 1_420_070_400_000n;

/**
 * Applications to join the server, where people say their name in the game. Only that answer is saved, so the blacklist knows which
 * Discord account belongs to which player. It never approves or rejects anyone.
 */
export namespace ApplicationUtils {
	// What went wrong the last time, for the website
	const problems = new Map<Snowflake, string>();
	// Servers where the reviewers were told that the questions have changed
	const warned = new Set<Snowflake>();

	export function start() {
		setInterval(refreshAll, REFRESH_MS);
		void refreshAll();
	}

	/** Discord sends new applications right away. This is for the ones that were missed, like when the bot was offline. */
	async function refreshAll() {
		for (const guild of CLIENT.guilds.cache.values()) {
			try {
				const store = new Store(guild);
				if (store.dbGuild().applicationsToggle) await refresh(store);
			}
			catch (error) {
				console.error("Couldn't read the join applications:", (error as Error).message);
			}
		}
	}

	export async function refresh(store: Store) {
		// Applications can change while Discord answers, and what it sent is out of date for those
		const known = new Map(getApplications(store.guild.id).map(({ requestId, status }) => [requestId, status]));
		const hasChanged = (requestId: Snowflake) => find(store, requestId)?.status !== known.get(requestId);
		const waiting = await fetchPage(store.guild, ApplicationStatus.Submitted);
		const approved = await fetchPage(store.guild, ApplicationStatus.Approved);
		for (const request of [...waiting, ...approved]) {
			if (!hasChanged(request.id)) await handleRequest(store, request);
		}
		// The rest was rejected or withdrawn
		if (waiting.length === PAGE_SIZE) return;
		const ids = new Set([...waiting, ...approved].map(({ id }) => id));
		for (const [requestId, status] of known) {
			if (status === ApplicationStatus.Submitted && !ids.has(requestId) && !hasChanged(requestId)) await forget(store, requestId, "Their application was rejected or withdrawn.");
		}
	}

	export async function handleGatewayEvent({ t: type, d: data }: { t: string, d: any }) {
		if (!type?.startsWith("GUILD_JOIN_REQUEST_")) return;
		const guild = CLIENT.guilds.cache.get(data.guild_id);
		if (!guild) return;
		const store = new Store(guild);
		if (!store.dbGuild().applicationsToggle) return;
		if (type === "GUILD_JOIN_REQUEST_DELETE") {
			// An approved one may be deleted later as well, and that person is still in the server
			if (find(store, data.id)?.status === ApplicationStatus.Submitted) await forget(store, data.id, "Their application was withdrawn.");
		}
		else if (data.request) {
			await handleRequest(store, { ...data.request, application_status: data.status ?? data.request.application_status });
		}
	}

	async function handleRequest(store: Store, request: JoinRequest) {
		const { application_status: status } = request;
		if (status === "REJECTED") {
			await forget(store, request.id, "Their application was rejected.");
			return;
		}
		if (status !== "SUBMITTED" && status !== "APPROVED") return;
		const before = find(store, request.id);
		// Someone who was let in before can leave and apply again. Discord doesn't say if that gets a new id.
		const isAgain = status === "SUBMITTED" && before?.status === ApplicationStatus.Approved;
		const isNew = !before || isAgain;
		if (isNew && !request.form_responses) return; // it's in the next refresh
		if (isAgain) db.delete(APPLICATION_TABLE).where(eq(APPLICATION_TABLE.id, before.id)).run(); // the answers may be different now
		const application = save(store, request);
		if (status === "SUBMITTED" && isNew && application.answer === null) await warnAboutQuestions(store);
		await GuildBlacklistUtils.askAboutApplicants(store, [application], { isNew });
	}

	function save(store: Store, request: JoinRequest): DbApplication {
		const status = request.application_status as ApplicationStatus;
		return db.insert(APPLICATION_TABLE).values({
			guildId: store.guild.id,
			requestId: request.id,
			userId: request.user_id,
			username: request.user?.username,
			answer: readAnswer(request, store.dbGuild().applicationQuestions),
			status,
			time: BigInt(new Date(request.created_at).getTime()),
		})
			// The answers can't change, and someone may have asked for theirs to be deleted
			.onConflictDoUpdate({ target: [APPLICATION_TABLE.guildId, APPLICATION_TABLE.requestId], set: { status } })
			.returning().get();
	}

	/** The name they gave, or null if the form didn't have any of the chosen questions. */
	function readAnswer(request: JoinRequest, questions: string[]) {
		const answers = (request.form_responses ?? [])
			.filter(({ label, response }) => questions.includes(label?.trim()) && typeof response === "string")
			.map(({ response }) => String(response).trim());
		return answers.length ? answers.join(" ").substring(0, MAX_ANSWER) : null;
	}

	async function warnAboutQuestions(store: Store) {
		if (warned.has(store.guild.id)) return;
		warned.add(store.guild.id);
		await GuildBlacklistUtils.tellReviewers(store, "The newest application to join doesn't have the question I read names from, so I can't check it. If the form was changed, a server administrator has to choose the question again: on the website, go to Blacklist and press Join applications.");
	}

	async function forget(store: Store, requestId: Snowflake, why: string) {
		const application = db.delete(APPLICATION_TABLE)
			.where(and(eq(APPLICATION_TABLE.guildId, store.guild.id), eq(APPLICATION_TABLE.requestId, requestId))).returning().get();
		if (application) await GuildBlacklistUtils.dropApplicantQuestions(store, application.userId, why);
	}

	const find = (store: Store, requestId: Snowflake) => getApplications(store.guild.id).find(application => application.requestId === requestId);

	export function getApplications(guildId: Snowflake) {
		return db.select().from(APPLICATION_TABLE).where(eq(APPLICATION_TABLE.guildId, guildId)).all();
	}

	// ====================================================================
	//                               Discord
	// ====================================================================

	async function fetchPage(guild: Guild, status: ApplicationStatus, before?: bigint): Promise<JoinRequest[]> {
		const query = new URLSearchParams({ status, limit: String(PAGE_SIZE) });
		if (before) query.set("before", String(before));
		try {
			const { guild_join_requests: requests } = await guild.client.rest.get(`/guilds/${guild.id}/requests`, { query }) as { guild_join_requests?: JoinRequest[] };
			// Without the permission, Discord can answer with only a number
			if (!requests) throw new CustomError({ message: "Discord didn't send the applications. Give the bot the Kick Members permission.", log: false });
			problems.delete(guild.id);
			return requests;
		}
		catch (error) {
			const message = error instanceof DiscordAPIError && error.status === 403
				? "Discord doesn't let the bot read the applications. Give it the Kick Members permission, and check that people have to apply to join this server."
				: error instanceof CustomError ? error.message : "Discord couldn't send the applications. Try again in a few minutes.";
			if (!(error instanceof CustomError)) console.error("Couldn't read the join applications:", (error as Error).message);
			problems.set(guild.id, message);
			throw new CustomError({ message, log: false });
		}
	}

	/** Every approved application that Discord still has, newest first. */
	async function fetchApproved(guild: Guild) {
		const requests = new Map<Snowflake, JoinRequest>();
		let before: bigint;
		for (let page = 0; page < MAX_PAGES; page++) {
			const found = await fetchPage(guild, ApplicationStatus.Approved, before);
			const count = requests.size;
			found.forEach(request => requests.set(request.id, request));
			if (found.length < PAGE_SIZE || requests.size === count) break;
			// Discord compares this with the time of the review. One millisecond later, because several can have the same time.
			const oldest = Math.min(...found.map(request => new Date(request.reviewed_at ?? request.created_at).getTime()));
			before = (BigInt(oldest) + 1n - DISCORD_EPOCH) << 22n;
		}
		return [...requests.values()];
	}

	// ====================================================================
	//                              Settings
	// ====================================================================

	/** For choosing the question on the website. Only the questions are shown, without anyone's answers. */
	export async function getSettings(store: Store) {
		const { applicationsToggle, applicationQuestions } = store.dbGuild();
		const counts = new Map<string, number>(applicationQuestions.map(question => [question, 0]));
		let total = 0;
		let problem: string = null;
		try {
			const requests = [...await fetchPage(store.guild, ApplicationStatus.Submitted), ...await fetchPage(store.guild, ApplicationStatus.Approved)];
			total = requests.length;
			for (const { form_responses: responses } of requests) {
				for (const { label, field_type: type } of responses ?? []) {
					if (label && (type === "TEXT_INPUT" || type === "PARAGRAPH")) counts.set(label.trim(), (counts.get(label.trim()) ?? 0) + 1);
				}
			}
		}
		catch (error) {
			problem = (error as Error).message;
		}
		const applications = getApplications(store.guild.id);
		return {
			isOn: applicationsToggle,
			chosen: applicationQuestions,
			questions: [...counts].map(([label, count]) => ({ label, count })),
			total,
			saved: applications.filter(({ answer }) => answer).length,
			problem,
		};
	}

	export const getProblem = (guildId: Snowflake) => problems.get(guildId) ?? null;

	/** Starts again with the chosen questions, and reads the applications Discord still has. Returns how many names were saved. */
	export async function turnOn(store: Store, actor: GuildMember, questions: string[]) {
		// First, so nothing changes if Discord doesn't answer
		const requests = [...await fetchPage(store.guild, ApplicationStatus.Submitted), ...await fetchApproved(store.guild)];
		db.transaction(() => {
			db.update(GUILD_TABLE).set({ applicationsToggle: true, applicationQuestions: questions }).where(eq(GUILD_TABLE.guildId, store.guild.id)).run();
			deleteNames(store.guild.id);
			requests.forEach(request => save(store, request));
		});
		warned.delete(store.guild.id);
		WebsiteLogUtils.add(store.guild.id, actor.id, LogType.Blacklist, "turned on reading names from applications to join");
		const applications = getApplications(store.guild.id);
		await GuildBlacklistUtils.askAboutApplicants(store, applications, { ping: false });
		return applications.filter(({ answer }) => answer).length;
	}

	export function turnOff(store: Store, actor: GuildMember) {
		db.update(GUILD_TABLE).set({ applicationsToggle: false }).where(eq(GUILD_TABLE.guildId, store.guild.id)).run();
		deleteNames(store.guild.id);
		problems.delete(store.guild.id);
		WebsiteLogUtils.add(store.guild.id, actor.id, LogType.Blacklist, "turned off reading names from applications to join");
	}

	function deleteNames(guildId: Snowflake) {
		db.delete(APPLICATION_TABLE).where(eq(APPLICATION_TABLE.guildId, guildId)).run();
	}
}
