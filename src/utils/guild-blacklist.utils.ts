import {
	ActionRowBuilder,
	bold,
	ButtonBuilder,
	ButtonStyle,
	EmbedBuilder,
	type GuildMember,
	type GuildTextBasedChannel,
	messageLink,
	PermissionFlagsBits,
	roleMention,
	type Snowflake,
	userMention,
	UserSelectMenuBuilder,
	type UserSelectMenuInteraction,
} from "discord.js";
import { and, asc, desc, eq, inArray, isNull, lt, ne } from "drizzle-orm";
import { truncate } from "lodash-es";

import { db } from "../db/db.ts";
import {
	APPLICATION_TABLE,
	BLACKLIST_ACCOUNT_TABLE,
	BLACKLIST_ENTRY_TABLE,
	BLACKLIST_REMOVED_TABLE,
	BLACKLIST_REPORT_TABLE,
	type DbApplication,
	type DbBlacklistAccount,
	type DbBlacklistEntry,
	type DbBlacklistRemoved,
	type DbBlacklistReport,
	GUILD_TABLE,
} from "../db/schema.ts";
import type { Store } from "../db/store.ts";
import { BlacklistModal } from "../modals/blacklist.modal.ts";
import { AccountStatus, ApplicationStatus, BlacklistCategory, LogType, MemberRemovalReason, ReportStatus } from "../types/db.types.ts";
import type { ButtonInteraction, ModalInteraction, SlashInteraction } from "../types/interaction.types.ts";
import { AdminUtils } from "./admin.utils.ts";
import { CustomError, OnGuildBlacklistError } from "./error.utils.ts";
import { HoldUtils } from "./hold.utils.ts";
import { MemberUtils } from "./member.utils.ts";
import { PersonLogUtils } from "./person-log.utils.ts";
import { escapeMarkdown } from "./string.utils.ts";
import { WebsiteLinkUtils } from "./website-link.utils.ts";
import { WebsiteLogUtils } from "./website-log.utils.ts";

const MAX_WAITING_REPORTS = 5; // per person
const KEEP_DECIDED_MS = 90n * 24n * 60n * 60_000n;
const PAGE_LENGTH = 10;
const MAX_WITNESSES = 10;

export interface PlayerDetails {
	ign: string;
	reason: string;
	guildName?: string;
	categories?: BlacklistCategory[];
	userIds?: Snowflake[];
}

/**
 * Players who can't use any queue. Members report them by their name in the game, and people with the reviewer role decide.
 * Being a bot admin isn't enough to change the blacklist, only to see it.
 */
export namespace GuildBlacklistUtils {
	export const REPORT_ID = "blacklist-report";
	export const RETRY_ID = "blacklist-retry";
	export const APPROVE_ID = "blacklist-approve";
	export const DECLINE_ID = "blacklist-decline";
	export const SAME_ID = "blacklist-same";
	export const DIFFERENT_ID = "blacklist-different";
	export const UNDO_ID = "blacklist-undo";
	export const FORGET_ID = "blacklist-forget";
	export const EDIT_ID = "blacklist-edit";
	export const REMOVE_ID = "blacklist-remove";
	export const REMOVE_SURE_ID = "blacklist-remove-sure";
	export const PAGE_ID = "blacklist-page";
	export const WITNESSES_ID = "blacklist-witnesses";

	export const MAX_REASON = 1500;
	export const MAX_GUILD = 30;
	export const MAX_NOTE = 300;

	export const CATEGORIES: [value: BlacklistCategory, label: string][] = [
		[BlacklistCategory.KillStealer, "KSer"],
		[BlacklistCategory.Scammer, "Scammer (All Types)"],
		[BlacklistCategory.Toxic, "Toxic"],
		[BlacklistCategory.ChannelTakeover, "CH Takeover / Threats"],
		[BlacklistCategory.DeathThreats, "Death Threats"],
		[BlacklistCategory.SoldSpot, "Sold Spot"],
		[BlacklistCategory.QueueSkipping, "Queue Skipping / Swap"],
		[BlacklistCategory.Macro, "Macro / Botter"],
		[BlacklistCategory.HuntedGuildies, "Hunted Guildies"],
	];

	/** Their names, in the order of the list. */
	export function getCategoryNames(categories: BlacklistCategory[]) {
		return CATEGORIES.filter(([value]) => categories.includes(value)).map(([, label]) => label);
	}

	// What someone typed when the form had a mistake, so they don't have to start again
	const drafts = new Map<string, BlacklistModal.Values>();
	const draftKey = (inter: { guildId: string, user: { id: string } }) => `${inter.guildId}:${inter.user.id}`;

	// ====================================================================
	//                              Who can do what
	// ====================================================================

	/** Only these people can choose who reviews reports. Otherwise a bot admin could give it to themselves. */
	export function canSetUp(member: GuildMember) {
		return member.permissions.has(PermissionFlagsBits.Administrator);
	}

	export function canReview(store: Store, member: GuildMember) {
		const { blacklistRoleId } = store.dbGuild();
		return canSetUp(member) || Boolean(blacklistRoleId && member.roles.cache.has(blacklistRoleId));
	}

	export function canView(store: Store, member: GuildMember) {
		return canReview(store, member) || AdminUtils.isAdmin(store, member);
	}

	/** The website's page for members. It's off for them until there's a role. */
	export function canSeePage(store: Store, member: GuildMember) {
		const { blacklistViewRoleId } = store.dbGuild();
		return canView(store, member) || Boolean(blacklistViewRoleId && member.roles.cache.has(blacklistViewRoleId));
	}

	export function isSetUp(store: Store) {
		const { blacklistRoleId, blacklistReviewChannelId } = store.dbGuild();
		return Boolean(blacklistRoleId && blacklistReviewChannelId);
	}

	export function verifyCanReview(store: Store, member: GuildMember) {
		if (!canReview(store, member)) throw new CustomError({ message: "Only people who review blacklist reports can do that", log: false });
	}

	export function verifyCanView(store: Store, member: GuildMember) {
		if (!canView(store, member)) throw new CustomError({ message: "Only admins can see the blacklist", log: false });
	}

	// ====================================================================
	//                                 Names
	// ====================================================================

	const toKey = (name: string) => name.normalize("NFKC").toLowerCase();

	/** Everything in someone's names that could be their name in the game. "Ada | Ann (EST)" could be Ada, Ann or EST. */
	function toNameKeys(username: string, otherNames: string[]) {
		const toWords = (name: string) => toKey(name).split(/[^\p{L}\p{N}]+/u);
		const words = [...otherNames, username].filter(Boolean).flatMap(toWords);
		const withoutAccents = words.map(word => word.normalize("NFD").replace(/\p{M}/gu, ""));
		// Usernames are unique, so people often have to add numbers to the name they want
		const withoutNumbers = toWords(username ?? "").map(word => word.replace(/\d+$/, ""));
		return new Set([...words, ...withoutAccents, ...withoutNumbers].filter(Boolean));
	}

	/** Their names in Discord, and the ones they gave when they applied to join. */
	function getNameKeys(guildId: Snowflake, member: GuildMember) {
		const { username, globalName } = member.user;
		return toNameKeys(username, [member.displayName, globalName, ...getApplications(guildId, member.id).map(({ answer }) => answer)]);
	}

	function getApplications(guildId: Snowflake, userId?: Snowflake) {
		return db.select().from(APPLICATION_TABLE)
			.where(and(eq(APPLICATION_TABLE.guildId, guildId), userId ? eq(APPLICATION_TABLE.userId, userId) : undefined)).orderBy(desc(APPLICATION_TABLE.time)).all();
	}

	/** The newest application with a name in it. */
	export function getApplication(guildId: Snowflake, userId: Snowflake) {
		const applications = getApplications(guildId, userId);
		return applications.find(({ answer }) => answer) ?? applications[0];
	}

	/** People who gave this name when they applied to join. */
	export function getApplicants(guildId: Snowflake, ignKey: string) {
		return [...new Set(getApplications(guildId).filter(({ answer }) => answer && toNameKeys(null, [answer]).has(ignKey)).map(({ userId }) => userId))];
	}

	/** Cleans up what was typed. Throws an error that explains what's wrong with it. */
	export function readDetails({ ign, reason, guildName, userIds }: Partial<PlayerDetails>): PlayerDetails {
		const name = String(ign ?? "").trim();
		if (!name) throw problem("Add their name in the game first.");
		if (!/^[\p{L}\p{N}]{2,20}$/u.test(name)) throw problem("That isn't one name from the game. Names only have letters and numbers, so leave out spaces and symbols, and add one character at a time.");
		const text = String(reason ?? "").trim().substring(0, MAX_REASON);
		if (!text) throw problem("Say what happened first.");
		return { ign: name, reason: text, guildName: String(guildName ?? "").trim().substring(0, MAX_GUILD) || null, userIds: userIds ?? [] };
	}

	/** Every player on the blacklist needs at least one. */
	function readCategories(sent: unknown) {
		const categories = CATEGORIES.map(([value]) => value).filter(value => Array.isArray(sent) && sent.includes(value));
		if (!categories.length) throw problem("Choose at least one category.");
		return categories;
	}

	const problem = (message: string) => new CustomError({ message, log: false });

	// ====================================================================
	//                                Storage
	// ====================================================================

	export function getEntries(guildId: Snowflake) {
		return db.select().from(BLACKLIST_ENTRY_TABLE).where(eq(BLACKLIST_ENTRY_TABLE.guildId, guildId)).orderBy(asc(BLACKLIST_ENTRY_TABLE.ignKey)).all();
	}

	export function getAccounts(guildId: Snowflake) {
		return db.select().from(BLACKLIST_ACCOUNT_TABLE).where(eq(BLACKLIST_ACCOUNT_TABLE.guildId, guildId)).orderBy(asc(BLACKLIST_ACCOUNT_TABLE.id)).all();
	}

	/** Newest first, except for reports that are waiting, where the oldest needs an answer first. */
	export function getReports(guildId: Snowflake, status: ReportStatus) {
		return db.select().from(BLACKLIST_REPORT_TABLE)
			.where(and(eq(BLACKLIST_REPORT_TABLE.guildId, guildId), eq(BLACKLIST_REPORT_TABLE.status, status)))
			.orderBy(status === ReportStatus.Waiting ? asc(BLACKLIST_REPORT_TABLE.id) : desc(BLACKLIST_REPORT_TABLE.decidedTime)).all();
	}

	function getEntry(guildId: Snowflake, id: bigint) {
		const entry = db.select().from(BLACKLIST_ENTRY_TABLE).where(and(eq(BLACKLIST_ENTRY_TABLE.guildId, guildId), eq(BLACKLIST_ENTRY_TABLE.id, id))).get();
		if (!entry) throw problem("They're no longer on the blacklist.");
		return entry;
	}

	function findByName(guildId: Snowflake, ign: string) {
		return db.select().from(BLACKLIST_ENTRY_TABLE).where(and(eq(BLACKLIST_ENTRY_TABLE.guildId, guildId), eq(BLACKLIST_ENTRY_TABLE.ignKey, toKey(ign)))).get();
	}

	function getReport(guildId: Snowflake, id: bigint) {
		return db.select().from(BLACKLIST_REPORT_TABLE).where(and(eq(BLACKLIST_REPORT_TABLE.guildId, guildId), eq(BLACKLIST_REPORT_TABLE.id, id))).get();
	}

	/** Throws if someone else has already decided. */
	function getWaitingReport(guildId: Snowflake, id: bigint) {
		const report = getReport(guildId, id);
		if (report?.status !== ReportStatus.Waiting) throw problem(report ? `This report has already been ${report.status}.` : "This report has been deleted.");
		return report;
	}

	const record = (store: Store, actorId: Snowflake | null, text: string) => WebsiteLogUtils.add(store.guild.id, actorId, LogType.Blacklist, text);

	// ====================================================================
	//                            Keeping people out
	// ====================================================================

	/** For places that only have an id, and where the person has been checked by name before. */
	export function isAccountBlocked(guildId: Snowflake, userId: Snowflake) {
		return db.select().from(BLACKLIST_ACCOUNT_TABLE).where(and(
			eq(BLACKLIST_ACCOUNT_TABLE.guildId, guildId),
			eq(BLACKLIST_ACCOUNT_TABLE.userId, userId),
			ne(BLACKLIST_ACCOUNT_TABLE.status, AccountStatus.Different)
		)).all().length > 0;
	}

	/**
	 * Throws if they're on the blacklist. Someone who only has the same name is kept out as well until a reviewer has checked,
	 * even if they change their name in the meantime. Has to be called outside of a transaction.
	 */
	export async function verifyAllowed(store: Store, member: GuildMember) {
		const guildId = store.guild.id;
		const matches = findNewMatches(guildId, member);
		await repostMatches(store, guildId, member.id);
		for (const entry of matches) await reportMatch(store, entry, member.id, "queue");
		if (matches.length || isAccountBlocked(guildId, member.id)) {
			const actorId = store.actorId ?? store.inter?.user.id;
			PersonLogUtils.add(guildId, member.id, "Was stopped from using the queues because of the blacklist");
			throw new OnGuildBlacklistError(actorId && actorId !== member.id ? member.displayName : undefined);
		}
		await mentionWaitingReport(store, member);
	}

	/** Players with the same name as this person, leaving out the ones a reviewer has already looked at. */
	function findNewMatches(guildId: Snowflake, member: GuildMember) {
		const entries = db.select().from(BLACKLIST_ENTRY_TABLE)
			.where(and(eq(BLACKLIST_ENTRY_TABLE.guildId, guildId), inArray(BLACKLIST_ENTRY_TABLE.ignKey, [...getNameKeys(guildId, member)]))).all();
		if (!entries.length) return [];
		const known = db.select().from(BLACKLIST_ACCOUNT_TABLE)
			.where(and(eq(BLACKLIST_ACCOUNT_TABLE.guildId, guildId), eq(BLACKLIST_ACCOUNT_TABLE.userId, member.id))).all();
		return entries.filter(entry => !known.some(account => account.entryId === entry.id));
	}

	const MATCH_TEXTS = {
		waiting: "Someone in a queue has the same name as a player on the blacklist. They keep their spot until you answer.",
		queue: "Someone with the same name as a player on the blacklist tried to use the queues. They can't until you answer.",
		applied: "Someone who applied to join the server could be a player on the blacklist. Their application is still waiting, and I haven't changed it.",
		joined: "Someone in the server could be a player on the blacklist, going by the name they gave when they applied to join. They can't join a queue until you answer.",
	};

	const isApplying = (guildId: Snowflake, userId: Snowflake) => getApplications(guildId, userId)[0]?.status === ApplicationStatus.Submitted;

	/** Compares applications to the blacklist. People who aren't in the server any more are left out until they use a queue. */
	export async function askAboutApplicants(store: Store, applications: DbApplication[], { ping = true, isNew = false, onlyEntry }: { ping?: boolean, isNew?: boolean, onlyEntry?: DbBlacklistEntry } = {}) {
		const entries = onlyEntry ? [onlyEntry] : getEntries(store.guild.id);
		const accounts = getAccounts(store.guild.id);
		for (const { userId, username, answer, status } of applications) {
			const isWaiting = status === ApplicationStatus.Submitted;
			const own = accounts.filter(account => account.userId === userId);
			const keys = toNameKeys(username, [answer]);
			const found = entries.filter(entry => keys.has(entry.ignKey) && !own.some(account => account.entryId === entry.id));
			if (found.length && (isWaiting || await store.jsMember(userId))) {
				for (const entry of found) await reportMatch(store, entry, userId, isWaiting ? "applied" : "joined", ping);
			}
			if (!isNew || !isWaiting) continue;
			const who = `${userMention(userId)} (${escapeMarkdown(username ?? "unknown")}) applied to join the server.`;
			const known = own.find(account => account.status === AccountStatus.Same);
			if (known) {
				const entry = getEntry(store.guild.id, known.entryId);
				await postForReview(store, {
					content: `${who} That account belongs to ${bold(escapeMarkdown(entry.ign))}, who is on the blacklist. I haven't changed their application.`,
					embeds: [getPlayerEmbed(entry, getApprovedReports(entry)).addFields(getHistoryLink(entry))],
					components: [],
				});
			}
			await mentionReportedApplicant(store, who, userId, keys);
			await mentionRemovedApplicant(store, who, userId, keys);
		}
	}

	/** The report may be right, so the reviewers should look at it before this person is let in. */
	async function mentionReportedApplicant(store: Store, who: string, applicantId: Snowflake, keys: Set<string>) {
		// Players on the blacklist have been asked about already
		const reports = getReports(store.guild.id, ReportStatus.Waiting)
			.filter(({ ign, ignKey, userId }) => (userId ? userId === applicantId : keys.has(ignKey) && !findByName(store.guild.id, ign)));
		if (!reports.length) return;
		const names = [...new Set(reports.map(({ ign }) => bold(escapeMarkdown(ign))))].join(" and ");
		await postForReview(store, {
			content: `${who} They could be ${names}, who was reported. Nobody has approved or declined that yet, so check it before you let them in. I haven't changed their application.`,
			embeds: [new EmbedBuilder().setTitle(`Waiting reports (${reports.length})`).setDescription(listReports(reports))],
			components: [],
		});
	}

	/** They aren't on the blacklist any more, so this doesn't ping anyone. */
	async function mentionRemovedApplicant(store: Store, who: string, applicantId: Snowflake, keys: Set<string>) {
		for (const removed of getRemoved(store.guild.id)) {
			const isAccount = removed.userIds.includes(applicantId);
			if (!isAccount && !keys.has(removed.ignKey)) continue;
			const name = bold(escapeMarkdown(removed.ign));
			await postForReview(store, {
				content: `${who} ${isAccount ? `That account belongs to ${name}` : `They have the same name as ${name}`}, who used to be on the blacklist. ${userMention(removed.removedBy)} took them off on <t:${Math.floor(Number(removed.time) / 1000)}:D>. They can use the queues, and I haven't changed their application.`,
				embeds: [getPlayerEmbed(removed, getReports(store.guild.id, ReportStatus.Approved).filter(({ ignKey }) => ignKey === removed.ignKey))],
				components: [row(button(`${FORGET_ID}:${removed.id}`, "Don't mention them again", ButtonStyle.Secondary))],
			}, false);
		}
	}

	export async function tellReviewers(store: Store, content: string) {
		await postForReview(store, { content, embeds: [], components: [] });
	}

	/** When an application is rejected or withdrawn, there's nothing left to ask. Members may have applied before, so their questions stay. */
	export async function dropApplicantQuestions(store: Store, userId: Snowflake, why: string) {
		if (getApplications(store.guild.id, userId).length || await store.jsMember(userId)) return;
		const open = getAccounts(store.guild.id).filter(account => account.userId === userId && account.status === AccountStatus.Possible);
		if (!open.length) return;
		db.delete(BLACKLIST_ACCOUNT_TABLE).where(inArray(BLACKLIST_ACCOUNT_TABLE.id, open.map(({ id }) => id))).run();
		await closeMatches(store, open, why);
	}

	async function reportMatch(store: Store, entry: DbBlacklistEntry, userId: Snowflake, where: keyof typeof MATCH_TEXTS, ping = true) {
		const account = db.insert(BLACKLIST_ACCOUNT_TABLE)
			.values({ guildId: store.guild.id, entryId: entry.id, userId, status: AccountStatus.Possible, time: BigInt(Date.now()) })
			.onConflictDoNothing().returning().get();
		if (!account) return;
		await postMatch(store, entry, account, where, ping);
	}

	async function postMatch(store: Store, entry: DbBlacklistEntry, account: DbBlacklistAccount, where: keyof typeof MATCH_TEXTS, ping = true) {
		const message = await postForReview(store, { ...getMatchView(entry, account), content: MATCH_TEXTS[where] }, ping);
		if (message) db.update(BLACKLIST_ACCOUNT_TABLE).set({ channelId: message.channelId, messageId: message.id }).where(eq(BLACKLIST_ACCOUNT_TABLE.id, account.id)).run();
	}

	/** Tries again with questions that couldn't be posted, or nobody would ever see them in Discord. */
	async function repostMatches(store: Store, guildId: Snowflake, userId?: Snowflake) {
		for (const account of getAccounts(guildId)) {
			if (account.status !== AccountStatus.Possible || account.messageId || (userId && account.userId !== userId)) continue;
			await postMatch(store, getEntry(guildId, account.entryId), account, isApplying(guildId, account.userId) ? "applied" : "queue");
		}
	}

	// Only so that reviewers aren't told twice. It's fine to tell them again after a restart.
	const mentioned = new Set<string>();

	/** Nobody is kept out because of a report that hasn't been checked, but the reviewers should know that the player may be here. */
	async function mentionWaitingReport(store: Store, member: GuildMember) {
		const keys = getNameKeys(store.guild.id, member);
		const report = getReports(store.guild.id, ReportStatus.Waiting).find(({ ignKey, userId }) => keys.has(ignKey) && !userId);
		if (!report || mentioned.has(`${report.id}:${member.id}`)) return;
		mentioned.add(`${report.id}:${member.id}`);
		await postForReview(store, {
			content: `${userMention(member.id)} just used the queues, and has the same name as ${bold(escapeMarkdown(report.ign))}, who was reported. They aren't kept out, because the report hasn't been approved yet.` +
				(report.messageId ? ` ${messageLink(report.channelId, report.messageId, report.guildId)}` : ""),
			embeds: [],
			components: [],
		}, false);
	}

	async function removeFromQueues(store: Store, userId: Snowflake) {
		const queueIds = new Set(store.dbMembers().filter(member => member.userId === userId).map(member => member.queueId));
		if (queueIds.size) {
			await MemberUtils.deleteMembers({
				store,
				queues: store.dbQueues().filter(queue => queueIds.has(queue.id)),
				reason: MemberRemovalReason.Kicked,
				by: { userId },
				force: true,
				quiet: true,
			});
		}
		HoldUtils.endHold(store, userId);
	}

	/** Takes their accounts out of the queues, and asks about people who are waiting with the same name. */
	async function enforce(store: Store, entry: DbBlacklistEntry) {
		db.delete(BLACKLIST_REMOVED_TABLE).where(and(eq(BLACKLIST_REMOVED_TABLE.guildId, entry.guildId), eq(BLACKLIST_REMOVED_TABLE.ignKey, entry.ignKey))).run();
		const accounts = getAccounts(store.guild.id).filter(account => account.entryId === entry.id && account.status === AccountStatus.Same);
		for (const { userId } of accounts) await removeFromQueues(store, userId);
		for (const userId of new Set(store.dbMembers().map(member => member.userId))) {
			const member = await store.jsMember(userId);
			if (member && findNewMatches(store.guild.id, member).some(({ id }) => id === entry.id)) await reportMatch(store, entry, userId, "waiting");
		}
		await askAboutApplicants(store, getApplications(store.guild.id), { onlyEntry: entry });
	}

	// ====================================================================
	//                          Changing the blacklist
	// ====================================================================

	function linkAccounts(entry: DbBlacklistEntry, userIds: Snowflake[]) {
		for (const userId of userIds) {
			db.insert(BLACKLIST_ACCOUNT_TABLE)
				.values({ guildId: entry.guildId, entryId: entry.id, userId, status: AccountStatus.Same, time: BigInt(Date.now()) })
				.onConflictDoUpdate({ target: [BLACKLIST_ACCOUNT_TABLE.entryId, BLACKLIST_ACCOUNT_TABLE.userId], set: { status: AccountStatus.Same } }).run();
		}
	}

	export async function add(store: Store, actor: GuildMember, sent: Partial<PlayerDetails>) {
		const { ign, reason, guildName, userIds } = readDetails(sent);
		const categories = readCategories(sent.categories);
		if (findByName(store.guild.id, ign)) throw problem(`${ign} is already on the blacklist.`);
		const entry = db.insert(BLACKLIST_ENTRY_TABLE)
			.values({ guildId: store.guild.id, ign, ignKey: toKey(ign), reason, guildName, categories, addedBy: actor.id, time: BigInt(Date.now()) }).returning().get();
		linkAccounts(entry, userIds);
		record(store, actor.id, `added ${ign} to the blacklist`);
		await enforce(store, entry);
		await refreshWaiting(store, entry.ignKey);
		return entry;
	}

	/** Adds the accounts that are given, and keeps the ones it had. */
	export async function edit(store: Store, actor: GuildMember, id: bigint, sent: Partial<PlayerDetails>) {
		const before = getEntry(store.guild.id, id);
		const { ign, reason, guildName, userIds } = readDetails(sent);
		const categories = readCategories(sent.categories);
		const other = findByName(store.guild.id, ign);
		if (other && other.id !== id) throw problem(`${ign} is already on the blacklist.`);
		const entry = db.update(BLACKLIST_ENTRY_TABLE).set({ ign, ignKey: toKey(ign), reason, guildName, categories }).where(eq(BLACKLIST_ENTRY_TABLE.id, id)).returning().get();
		if (entry.ignKey !== before.ignKey) {
			// These were about the old name
			const old = getAccounts(store.guild.id).filter(account => account.entryId === id && account.status !== AccountStatus.Same);
			db.delete(BLACKLIST_ACCOUNT_TABLE).where(and(eq(BLACKLIST_ACCOUNT_TABLE.entryId, id), ne(BLACKLIST_ACCOUNT_TABLE.status, AccountStatus.Same))).run();
			await closeMatches(store, old, `The name was changed to ${escapeMarkdown(ign)}.`);
		}
		linkAccounts(entry, userIds);
		record(store, actor.id, before.ign === ign ? `changed ${ign} on the blacklist` : `changed ${before.ign} to ${ign} on the blacklist`);
		await enforce(store, entry);
		for (const key of new Set([before.ignKey, entry.ignKey])) await refreshWaiting(store, key);
		return entry;
	}

	/** Remembers them, so that the reviewers know if they apply to join again. */
	export async function remove(store: Store, actor: GuildMember, id: bigint) {
		const entry = getEntry(store.guild.id, id);
		const accounts = getAccounts(store.guild.id).filter(account => account.entryId === id);
		db.delete(BLACKLIST_ACCOUNT_TABLE).where(eq(BLACKLIST_ACCOUNT_TABLE.entryId, id)).run();
		db.update(BLACKLIST_REPORT_TABLE).set({ entryId: null }).where(eq(BLACKLIST_REPORT_TABLE.entryId, id)).run();
		db.delete(BLACKLIST_ENTRY_TABLE).where(eq(BLACKLIST_ENTRY_TABLE.id, id)).run();
		db.insert(BLACKLIST_REMOVED_TABLE).values({
			guildId: entry.guildId,
			ign: entry.ign,
			ignKey: entry.ignKey,
			reason: entry.reason,
			categories: entry.categories,
			userIds: accounts.filter(({ status }) => status === AccountStatus.Same).map(({ userId }) => userId),
			removedBy: actor.id,
			time: BigInt(Date.now()),
		}).run();
		record(store, actor.id, `took ${entry.ign} off the blacklist`);
		await closeMatches(store, accounts, `${escapeMarkdown(entry.ign)} was taken off the blacklist.`);
		await refreshWaiting(store, entry.ignKey);
		return entry;
	}

	/** Players who were taken off the blacklist, newest first. */
	export function getRemoved(guildId: Snowflake): DbBlacklistRemoved[] {
		return db.select().from(BLACKLIST_REMOVED_TABLE).where(eq(BLACKLIST_REMOVED_TABLE.guildId, guildId)).orderBy(desc(BLACKLIST_REMOVED_TABLE.time)).all();
	}

	/** Nobody hears about them again, unless they're put back on the blacklist. */
	export function forget(store: Store, actor: GuildMember, id: bigint) {
		const removed = getRemoved(store.guild.id).find(player => player.id === id);
		if (!removed) throw problem("They've already been forgotten, or they're back on the blacklist.");
		db.delete(BLACKLIST_REMOVED_TABLE).where(eq(BLACKLIST_REMOVED_TABLE.id, id)).run();
		record(store, actor.id, `forgot that ${removed.ign} used to be on the blacklist`);
		return removed;
	}

	export function removeAccount(store: Store, actor: GuildMember, accountId: bigint) {
		const account = getAccount(store.guild.id, accountId);
		const entry = getEntry(store.guild.id, account.entryId);
		// Remembered, so having the same name doesn't keep them out again
		db.update(BLACKLIST_ACCOUNT_TABLE).set({ status: AccountStatus.Different }).where(eq(BLACKLIST_ACCOUNT_TABLE.id, accountId)).run();
		record(store, actor.id, `removed a Discord account from ${entry.ign} on the blacklist`);
		return entry;
	}

	function getAccount(guildId: Snowflake, id: bigint) {
		const account = db.select().from(BLACKLIST_ACCOUNT_TABLE).where(and(eq(BLACKLIST_ACCOUNT_TABLE.guildId, guildId), eq(BLACKLIST_ACCOUNT_TABLE.id, id))).get();
		if (!account) throw problem("This is out of date, because that player was changed or taken off the blacklist.");
		return account;
	}

	/** Answers whether someone with the same name is the player on the blacklist. */
	export async function answerMatch(store: Store, actor: GuildMember, accountId: bigint, isSame: boolean) {
		const account = getAccount(store.guild.id, accountId);
		if (account.status !== AccountStatus.Possible) throw problem("Someone has already answered this.");
		const entry = getEntry(store.guild.id, account.entryId);
		db.update(BLACKLIST_ACCOUNT_TABLE).set({ status: isSame ? AccountStatus.Same : AccountStatus.Different }).where(eq(BLACKLIST_ACCOUNT_TABLE.id, accountId)).run();
		const name = await getPersonName(store, account.userId);
		record(store, actor.id, isSame ? `confirmed that ${name} is ${entry.ign} from the blacklist` : `said that ${name} isn't ${entry.ign} from the blacklist`);
		if (isSame) await removeFromQueues(store, account.userId);
		await closeMatches(store, [account], `${userMention(actor.id)} said this ${isSame ? "is" : "isn't"} ${escapeMarkdown(entry.ign)}. ${isSame ? "They can't use the queues." : "They can use the queues."}`,
			[row(button(`${UNDO_ID}:${account.id}`, "Undo", ButtonStyle.Secondary))]);
		return { entry, name, isApplying: isApplying(store.guild.id, account.userId) };
	}

	/** Asks again, in the same message if it's still there. Also works for an account that was linked or removed without a question. */
	export async function undoAnswer(store: Store, actor: GuildMember, accountId: bigint) {
		const account = getAccount(store.guild.id, accountId);
		if (account.status === AccountStatus.Possible) throw problem("This was already undone.");
		const entry = getEntry(store.guild.id, account.entryId);
		db.update(BLACKLIST_ACCOUNT_TABLE).set({ status: AccountStatus.Possible }).where(eq(BLACKLIST_ACCOUNT_TABLE.id, accountId)).run();
		const name = await getPersonName(store, account.userId);
		record(store, actor.id, `took back the answer about ${name} and ${entry.ign} from the blacklist`);
		const view = { ...getMatchView(entry, account), content: `${userMention(actor.id)} took back the last answer. They can't join a queue until someone answers again, but keep a spot they already have.` };
		if (!await editMessage(store, account, view)) {
			const message = await postForReview(store, view, false);
			db.update(BLACKLIST_ACCOUNT_TABLE).set({ channelId: message?.channelId ?? null, messageId: message?.id ?? null }).where(eq(BLACKLIST_ACCOUNT_TABLE.id, accountId)).run();
		}
		return { entry, name };
	}

	/** People who applied may not be in the server. */
	const getPersonName = async (store: Store, userId: Snowflake) => (await store.jsMember(userId))?.displayName ?? getApplication(store.guild.id, userId)?.username ?? "someone";

	// ====================================================================
	//                                Reports
	// ====================================================================

	export async function approve(store: Store, actor: GuildMember, reportId: bigint, sentCategories: unknown) {
		const report = getWaitingReport(store.guild.id, reportId);
		const categories = readCategories(sentCategories);
		const existing = findByName(store.guild.id, report.ign);
		const entry = existing ? addToHistory(existing, report, categories) : db.insert(BLACKLIST_ENTRY_TABLE).values({
			guildId: store.guild.id,
			ign: report.ign,
			ignKey: report.ignKey,
			reason: report.reason,
			guildName: report.guildName,
			categories,
			reporterName: report.reporterName,
			addedBy: actor.id,
			time: BigInt(Date.now()),
			channelId: report.channelId,
			messageId: report.messageId,
			reportId: report.id,
		}).returning().get();
		if (report.userId) linkAccounts(entry, [report.userId]);
		decide(report, { status: ReportStatus.Approved, decidedBy: actor.id, entryId: entry.id, categories });
		const names = getCategoryNames(categories).join(", ");
		record(store, actor.id, existing
			? `approved another report about ${report.ign}, who was already on the blacklist: ${names}`
			: `approved the report about ${report.ign}, who is now on the blacklist for: ${names}`);
		await enforce(store, entry);
		await finishReport(store, report.id, Boolean(existing));
		return { report, isNew: !existing };
	}

	/** The report keeps its own details. Only what's missing is filled in on the player. */
	function addToHistory(entry: DbBlacklistEntry, report: DbBlacklistReport, categories: BlacklistCategory[]) {
		return db.update(BLACKLIST_ENTRY_TABLE)
			.set({ categories: readCategories([...entry.categories, ...categories]), guildName: entry.guildName ?? report.guildName })
			.where(eq(BLACKLIST_ENTRY_TABLE.id, entry.id)).returning().get();
	}

	export async function decline(store: Store, actor: GuildMember, reportId: bigint, note?: string) {
		const report = getWaitingReport(store.guild.id, reportId);
		decide(report, { status: ReportStatus.Declined, decidedBy: actor.id, note: String(note ?? "").trim().substring(0, MAX_NOTE) || null });
		record(store, actor.id, `declined the report about ${report.ign}`);
		await finishReport(store, report.id, false);
		return report;
	}

	/** Deletes one declined report, or all of them without an id. Their messages in Discord stay. */
	export async function deleteDeclined(store: Store, actor: GuildMember, reportId?: bigint) {
		const reports = getReports(store.guild.id, ReportStatus.Declined).filter(({ id }) => reportId === undefined || id === reportId);
		if (!reports.length) throw problem("There's nothing to delete.");
		db.delete(BLACKLIST_REPORT_TABLE).where(inArray(BLACKLIST_REPORT_TABLE.id, reports.map(({ id }) => id))).run();
		record(store, actor.id, reportId === undefined ? `deleted all declined reports (${reports.length})` : `deleted a declined report about ${reports[0].ign}`);
		for (const ignKey of new Set(reports.map(report => report.ignKey))) await refreshWaiting(store, ignKey);
		return reports;
	}

	/** Approved reports about a player, oldest first, leaving out the one they were first added for. */
	export function getHistory(entry: DbBlacklistEntry) {
		return db.select().from(BLACKLIST_REPORT_TABLE)
			.where(and(eq(BLACKLIST_REPORT_TABLE.guildId, entry.guildId), eq(BLACKLIST_REPORT_TABLE.entryId, entry.id)))
			.orderBy(asc(BLACKLIST_REPORT_TABLE.id)).all().filter(({ id }) => id !== entry.reportId);
	}

	/** The report a player was first added for, if there was one. */
	export function getSource(entry: DbBlacklistEntry) {
		return entry.reportId && getReport(entry.guildId, entry.reportId);
	}

	/** Every other report about the same name, newest first. */
	export function getOtherReports(report: DbBlacklistReport) {
		return db.select().from(BLACKLIST_REPORT_TABLE)
			.where(and(eq(BLACKLIST_REPORT_TABLE.guildId, report.guildId), eq(BLACKLIST_REPORT_TABLE.ignKey, report.ignKey), ne(BLACKLIST_REPORT_TABLE.id, report.id)))
			.orderBy(desc(BLACKLIST_REPORT_TABLE.id)).all();
	}

	/** The categories stay, because another report may be about the same thing. They can be changed with Edit. */
	export function removeFromHistory(store: Store, actor: GuildMember, reportId: bigint) {
		const report = getReport(store.guild.id, reportId);
		if (!report?.entryId) throw problem("That report isn't there any more.");
		const entry = getEntry(store.guild.id, report.entryId);
		db.update(BLACKLIST_REPORT_TABLE).set({ entryId: null }).where(eq(BLACKLIST_REPORT_TABLE.id, reportId)).run();
		record(store, actor.id, `removed a report from ${entry.ign} on the blacklist`);
		return entry;
	}

	/** Reports that are waiting say if the player is on the blacklist, and list the other reports about them. */
	async function refreshWaiting(store: Store, ignKey: string, exceptId?: bigint) {
		for (const report of getReports(store.guild.id, ReportStatus.Waiting)) {
			if (report.ignKey === ignKey && report.id !== exceptId) await editMessage(store, report, getReportView(report));
		}
	}

	function decide(report: DbBlacklistReport, decision: Partial<DbBlacklistReport>) {
		const now = BigInt(Date.now());
		db.update(BLACKLIST_REPORT_TABLE).set({ ...decision, decidedTime: now }).where(eq(BLACKLIST_REPORT_TABLE.id, report.id)).run();
		db.delete(BLACKLIST_REPORT_TABLE).where(and(lt(BLACKLIST_REPORT_TABLE.decidedTime, now - KEEP_DECIDED_MS), isNull(BLACKLIST_REPORT_TABLE.entryId))).run();
	}

	/** Takes the buttons off the message, and tells the person who sent the report. */
	async function finishReport(store: Store, id: bigint, wasListed: boolean) {
		const report = getReport(store.guild.id, id);
		await editMessage(store, report, getReportView(report));
		await refreshWaiting(store, report.ignKey);
		if (!report.reporterId) return;
		const reporter = await store.jsMember(report.reporterId);
		const name = bold(escapeMarkdown(report.ign));
		await reporter?.send({
			content: report.status === ReportStatus.Approved
				? `Your report about ${name} was approved, and ${wasListed ? "it was added to their history on the blacklist" : "they're on the blacklist now"}. Thank you.`
				: `Your report about ${name} was looked at, and it wasn't added to the blacklist.${report.note ? `\n${bold("Why:")} ${escapeMarkdown(report.note)}` : ""}`,
			allowedMentions: { parse: [] },
		}).catch(() => null); // they block DMs
	}

	async function postReport(store: Store, report: DbBlacklistReport, { files = [], note = "" }: { files?: { attachment: string, name: string }[], note?: string }) {
		const isListed = Boolean(findByName(report.guildId, report.ign));
		const content = `New report about ${bold(escapeMarkdown(report.ign))}${isListed ? ", who is already on the blacklist" : ""}.${note}`;
		const message = await postForReview(store, { ...getReportView(report), content, files }, !isListed);
		if (message) db.update(BLACKLIST_REPORT_TABLE).set({ channelId: message.channelId, messageId: message.id }).where(eq(BLACKLIST_REPORT_TABLE.id, report.id)).run();
		return Boolean(message);
	}

	/** When the bot starts: posts the reports that couldn't be posted when they were sent. */
	export async function postMissingReports(store: Store) {
		if (!isSetUp(store)) return;
		for (const report of getReports(store.guild.id, ReportStatus.Waiting)) {
			if (!report.messageId) await postReport(store, report, { note: " I couldn't post this when it was sent. If they added screenshots, ask them for those." });
		}
		await repostMatches(store, store.guild.id);
	}

	async function submitReport(inter: ModalInteraction, values: BlacklistModal.Values) {
		const { store } = inter;
		if (!isSetUp(store)) throw problem("Reports aren't set up yet.");
		const { ign, reason, guildName } = readDetails(values);
		const own = getReports(inter.guildId, ReportStatus.Waiting).filter(report => report.reporterId === inter.user.id);
		if (own.some(report => report.ignKey === toKey(ign) && report.reason === reason)) throw problem("You've already sent this report. An admin will look at it.");
		if (own.length >= MAX_WAITING_REPORTS) throw problem(`You have ${own.length} reports waiting for an answer. You can send more once an admin has looked at them.`);
		if (values.files?.some(file => !file.contentType?.startsWith("image/"))) throw problem("Screenshots have to be pictures. Use a link for anything else.");

		const report = db.insert(BLACKLIST_REPORT_TABLE).values({
			guildId: inter.guildId,
			ign,
			ignKey: toKey(ign),
			userId: values.userId ?? null,
			reason,
			guildName,
			reporterId: inter.user.id,
			reporterName: inter.member.displayName,
			time: BigInt(Date.now()),
		}).returning().get();
		const files = (values.files ?? []).map(({ url, name }) => ({ attachment: url, name }));
		const isPosted = await postReport(store, report, { files })
			// The pictures may be too big for the bot to post
			|| (files.length > 0 && await postReport(store, report, { note: " I couldn't add their screenshots, so ask them for those." }));
		await refreshWaiting(store, report.ignKey, report.id);
		PersonLogUtils.add(inter.guildId, inter.user.id, "Reported a player for the blacklist");
		if (!isPosted) return { report, answer: `Your report about ${bold(escapeMarkdown(ign))} was saved, but I couldn't post it in the admins' channel. Please tell an admin, so they know to look at it on the website.` };
		return { report, answer: `Thanks. Your report about ${bold(escapeMarkdown(ign))} was sent. Only the admins can see that it was you. I'll try to DM you when they've decided.` };
	}

	// The form has no room for this, because Discord only allows 5 fields
	function getWitnessRow(report: DbBlacklistReport) {
		const select = new UserSelectMenuBuilder().setCustomId(`${WITNESSES_ID}:${report.id}`).setPlaceholder("Did anyone else see it? Add them here").setMinValues(0).setMaxValues(MAX_WITNESSES);
		if (report.witnesses.length) select.setDefaultUsers(report.witnesses);
		return new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(select);
	}

	/** The person who sent the report says who else saw it. Choosing again replaces the ones from before. */
	export async function handleWitnesses(inter: UserSelectMenuInteraction, store: Store) {
		const report = getReport(inter.guildId, BigInt(inter.customId.split(":")[1]));
		if (report?.status !== ReportStatus.Waiting || report.reporterId !== inter.user.id) {
			await inter.update({ content: "This report has already been looked at, so it can't be changed.", components: [] });
			return;
		}
		const witnesses = inter.values.filter(id => id !== report.reporterId && id !== report.userId && !inter.users.get(id)?.bot);
		const after = db.update(BLACKLIST_REPORT_TABLE).set({ witnesses }).where(eq(BLACKLIST_REPORT_TABLE.id, report.id)).returning().get();
		await inter.update({
			content: witnesses.length
				? `Your report about ${bold(escapeMarkdown(report.ign))} says ${witnesses.map(id => userMention(id)).join(", ")} saw it too. They aren't told, but the admins may ask them about it.`
				: `Your report about ${bold(escapeMarkdown(report.ign))} doesn't have any witnesses.`,
			components: [getWitnessRow(after)],
			allowedMentions: { parse: [] },
		});
		await editMessage(store, after, getReportView(after));
	}

	// ====================================================================
	//                           Forms and buttons
	// ====================================================================

	export async function openReportForm(inter: ButtonInteraction | SlashInteraction) {
		if (!isSetUp(inter.store)) {
			await inter.respond({ content: "Reports aren't set up yet. A server administrator can do that with `/guild-blacklist setup`.", ephemeral: true });
			return;
		}
		await inter.showModal(BlacklistModal.getModal({ target: "report" }));
	}

	export async function openAddForm(inter: SlashInteraction) {
		verifyCanReview(inter.store, inter.member);
		await inter.showModal(BlacklistModal.getModal({ target: "add" }));
	}

	export async function submitForm(inter: ModalInteraction, values: BlacklistModal.Values) {
		const { store, member } = inter;
		const userIds = values.userId ? [values.userId] : [];
		let answer: string;
		let report: DbBlacklistReport;
		try {
			if (values.target === "report") {
				({ answer, report } = await submitReport(inter, values));
			}
			else {
				verifyCanReview(store, member);
				const entry = values.target === "add"
					? await add(store, member, { ...values, userIds })
					: await edit(store, member, BigInt(values.target), { ...values, userIds });
				answer = values.target === "add" ? `${bold(escapeMarkdown(entry.ign))} is on the blacklist now.` : `Saved ${bold(escapeMarkdown(entry.ign))}.`;
			}
		}
		catch (error) {
			if (!(error instanceof CustomError)) throw error;
			drafts.set(draftKey(inter), values);
			await inter.respond({
				content: `${error.message} Nothing was saved.${values.files?.length ? " You'll need to add your screenshots again." : ""}`,
				components: [row(button(RETRY_ID, "Fix it", ButtonStyle.Primary))],
				allowedMentions: { parse: [] },
			});
			return;
		}
		drafts.delete(draftKey(inter));
		await inter.respond({ content: answer, components: report ? [getWitnessRow(report)] : [], allowedMentions: { parse: [] } });
	}

	export async function submitApproval(inter: ModalInteraction, reportId: bigint, categories: string[]) {
		verifyCanReview(inter.store, inter.member);
		const { report, isNew } = await approve(inter.store, inter.member, reportId, categories);
		const name = bold(escapeMarkdown(report.ign));
		await inter.respond({ content: isNew ? `${name} is on the blacklist now.` : `Added this report to ${name}'s history.` });
	}

	export async function submitDecline(inter: ModalInteraction, reportId: bigint, note: string) {
		verifyCanReview(inter.store, inter.member);
		const report = await decline(inter.store, inter.member, reportId, note);
		await inter.respond({ content: `Declined the report about ${bold(escapeMarkdown(report.ign))}.` });
	}

	/** Returns false if the button isn't part of the blacklist. */
	export async function handleButton(inter: ButtonInteraction): Promise<boolean> {
		const [action, id] = inter.customId.split(":");
		const { store, member } = inter;
		const reviewing = [APPROVE_ID, DECLINE_ID, SAME_ID, DIFFERENT_ID, UNDO_ID, FORGET_ID, EDIT_ID, REMOVE_ID, REMOVE_SURE_ID];
		if (reviewing.includes(action)) verifyCanReview(store, member);

		switch (action) {
			case REPORT_ID:
				await openReportForm(inter);
				break;
			case RETRY_ID:
				await inter.showModal(BlacklistModal.getModal(drafts.get(draftKey(inter)) ?? { target: "report" }));
				break;
			case APPROVE_ID: {
				const { ign } = getWaitingReport(inter.guildId, BigInt(id));
				await inter.showModal(BlacklistModal.getApproveModal(BigInt(id), findByName(inter.guildId, ign) ? `Another report about ${ign}` : `Blacklist ${ign}`));
				break;
			}
			case DECLINE_ID:
				getWaitingReport(inter.guildId, BigInt(id));
				await inter.showModal(BlacklistModal.getDeclineModal(BigInt(id)));
				break;
			case SAME_ID:
			case DIFFERENT_ID: {
				await inter.deferReply({ ephemeral: true });
				const { entry, name, isApplying } = await answerMatch(store, member, BigInt(id), action === SAME_ID);
				await inter.respond(action === SAME_ID
					? `Done. ${escapeMarkdown(name)} can't use the queues, even if they change their name.${isApplying ? " Their application is still waiting, so reject it in Discord if you don't want them to join." : ""}`
					: `Done. ${escapeMarkdown(name)} can use the queues, and I won't ask about them and ${escapeMarkdown(entry.ign)} again. If that was a mistake, press Undo on the message.`);
				break;
			}
			case UNDO_ID: {
				await inter.deferReply({ ephemeral: true });
				const { name } = await undoAnswer(store, member, BigInt(id));
				await inter.respond(`Undone. Answer again about ${escapeMarkdown(name)} whenever you're ready. They can't join a queue until then.`);
				break;
			}
			case FORGET_ID: {
				const removed = forget(store, member, BigInt(id));
				await inter.update({ content: `${inter.message.content}\n\nI won't mention ${bold(escapeMarkdown(removed.ign))} again unless they're put back on the blacklist.`, components: [] });
				break;
			}
			case EDIT_ID: {
				const entry = getEntry(inter.guildId, BigInt(id));
				await inter.showModal(BlacklistModal.getModal({ target: id, ign: entry.ign, reason: entry.reason, guildName: entry.guildName, categories: entry.categories }));
				break;
			}
			case REMOVE_ID: {
				const entry = getEntry(inter.guildId, BigInt(id));
				await inter.update({
					content: `Take ${bold(escapeMarkdown(entry.ign))} off the blacklist? They'll be able to use the queues again. I'll remember them, and tell you here if they apply to join the server again.`,
					components: [row(button(`${REMOVE_SURE_ID}:${id}`, "Take them off", ButtonStyle.Danger))],
				});
				break;
			}
			case REMOVE_SURE_ID: {
				const entry = getEntry(inter.guildId, BigInt(id));
				await inter.update({ content: `${bold(escapeMarkdown(entry.ign))} is off the blacklist.`, embeds: [], components: [] });
				await remove(store, member, BigInt(id));
				break;
			}
			case PAGE_ID:
				verifyCanView(store, member);
				await inter.update(getListView(inter.guildId, Number(id)));
				break;
			default:
				return false;
		}
		return true;
	}

	/** Saves who reviews reports and where, and posts the report button. Only what's given is changed. */
	export async function setUp(store: Store, changes: { roleId?: Snowflake, viewRoleId?: Snowflake, reviewChannelId?: Snowflake, formChannel?: GuildTextBasedChannel | null }) {
		const { roleId, viewRoleId, reviewChannelId, formChannel } = changes;
		const before = store.dbGuild();
		const message = await formChannel?.send({
			embeds: [new EmbedBuilder()
				.setTitle("Report a player")
				.setDescription("Did someone scam, steal or cause trouble? Tell us their name in the game and what happened. The admins decide if the player goes on the blacklist. If they do, members may be able to read what you wrote, but only the admins see that it was you.")],
			components: [row(button(REPORT_ID, "Report a player", ButtonStyle.Danger))],
		});
		db.update(GUILD_TABLE).set({
			...(roleId === undefined ? {} : { blacklistRoleId: roleId }),
			...(viewRoleId === undefined ? {} : { blacklistViewRoleId: viewRoleId }),
			...(reviewChannelId === undefined ? {} : { blacklistReviewChannelId: reviewChannelId }),
			...(formChannel === undefined ? {} : { blacklistFormChannelId: formChannel?.id ?? null, blacklistFormMessageId: message?.id ?? null }),
			guildId: store.guild.id,
		}).where(eq(GUILD_TABLE.guildId, store.guild.id)).run();
		if (formChannel !== undefined && before.blacklistFormMessageId) {
			const old = await store.guild.channels.fetch(before.blacklistFormChannelId).catch(() => null) as GuildTextBasedChannel;
			await old?.messages.delete(before.blacklistFormMessageId).catch(() => null);
		}
	}

	// ====================================================================
	//                               Messages
	// ====================================================================

	/** Posts in the review channel, and pings the reviewers unless `ping` is false. Returns nothing if that didn't work. It's on the website too. */
	async function postForReview(store: Store, view: { content: string, embeds: EmbedBuilder[], components: ActionRowBuilder<ButtonBuilder>[], files?: { attachment: string, name: string }[] }, ping = true) {
		const { blacklistReviewChannelId, blacklistRoleId } = store.dbGuild();
		const roleId = ping && blacklistRoleId;
		if (!blacklistReviewChannelId) return;
		const channel = await store.guild.channels.fetch(blacklistReviewChannelId).catch(() => null) as GuildTextBasedChannel;
		return await channel?.send({
			...view,
			content: `${roleId ? `${roleMention(roleId)} ` : ""}${view.content}`,
			allowedMentions: { roles: roleId ? [roleId] : [] },
		}).catch((error: Error) => {
			console.error("Couldn't post in the blacklist review channel:", error.message);
		}) || undefined;
	}

	async function editMessage(store: Store, { channelId, messageId }: { channelId: Snowflake, messageId: Snowflake }, view: object): Promise<boolean> {
		if (!messageId) return false;
		const channel = await store.guild.channels.fetch(channelId).catch(() => null) as GuildTextBasedChannel;
		return Boolean(await channel?.messages.edit(messageId, { ...view, allowedMentions: { parse: [] } }).catch(() => null)); // it may have been deleted
	}

	async function closeMatches(store: Store, accounts: DbBlacklistAccount[], content: string, components: ActionRowBuilder<ButtonBuilder>[] = []) {
		for (const account of accounts) {
			if (account.status === AccountStatus.Possible) await editMessage(store, account, { content, components });
		}
	}

	function getReportView(report: DbBlacklistReport) {
		const others = getOtherReports(report);
		const isWaiting = report.status === ReportStatus.Waiting;
		const applicants = isWaiting && !report.userId ? getApplicants(report.guildId, report.ignKey).slice(0, 10) : [];
		const entry = isWaiting && findByName(report.guildId, report.ign);
		const listed = entry || (report.entryId && getEntry(report.guildId, report.entryId));
		const embed = new EmbedBuilder()
			.setTitle(escapeMarkdown(report.ign))
			.setDescription(describeReason(report.reason))
			.addFields(
				...(entry ? [{ name: "Already on the blacklist", value: `${getCategoryNames(entry.categories).join(", ") || "No category yet"}. Approving adds this report to their history.` }] : []),
				...(report.categories.length ? [{ name: "Categories", value: getCategoryNames(report.categories).join(", ") }] : []),
				{ name: "Guild", value: escapeMarkdown(report.guildName ?? "Not given"), inline: true },
				...(applicants.length ? [{ name: "Gave this name when they applied to join", value: applicants.map(id => userMention(id)).join(" ") }] : []),
				...(report.userId ? [{ name: "Their Discord", value: userMention(report.userId), inline: true }] : []),
				{ name: "Reported by", value: report.reporterId ? `${userMention(report.reporterId)} (${escapeMarkdown(report.reporterName)})` : escapeMarkdown(report.reporterName), inline: true },
				...(report.witnesses.length ? [{ name: "Seen by", value: report.witnesses.map(id => userMention(id)).join(" ") }] : []),
				...(others.length ? [{ name: `Other reports about them (${others.length})`, value: listReports(others) }] : [])
			);
		if (report.status !== ReportStatus.Waiting) {
			embed.addFields({ name: report.status === ReportStatus.Approved ? "Approved by" : "Declined by", value: `${userMention(report.decidedBy)}${report.note ? `: ${escapeMarkdown(report.note)}` : ""}` });
		}
		if (listed) embed.addFields(getHistoryLink(listed));
		return {
			embeds: [embed],
			components: isWaiting
				? [row(button(`${APPROVE_ID}:${report.id}`, "Approve", ButtonStyle.Danger), button(`${DECLINE_ID}:${report.id}`, "Decline", ButtonStyle.Secondary))]
				: [],
		};
	}

	/** What a player did, for messages about someone who could be them. */
	function getPlayerEmbed({ ign, categories, reason }: Pick<DbBlacklistEntry, "ign" | "categories" | "reason">, reports: DbBlacklistReport[]) {
		return new EmbedBuilder()
			.setTitle(escapeMarkdown(ign))
			.setDescription(`${getCategoryNames(categories).join(", ")}\n${describeReason(reason)}`)
			.addFields(reports.length ? [{ name: `Reports about them (${reports.length})`, value: listReports(reports) }] : []);
	}

	/** One line for each report, as many as fit. */
	function listReports(reports: DbBlacklistReport[]) {
		const short = (text: string, length: number) => escapeMarkdown(truncate(text.replace(/\s+/g, " "), { length }));
		const lines: string[] = [];
		for (const [index, report] of reports.entries()) {
			const what = report.status === ReportStatus.Approved ? getCategoryNames(report.categories).join(", ") || "Approved" : report.status === ReportStatus.Declined ? "Declined" : "Waiting";
			const link = report.messageId ? ` [Open](${messageLink(report.channelId, report.messageId, report.guildId)})` : "";
			const line = `- <t:${Math.floor(Number(report.time) / 1000)}:d> ${bold(what)}: ${short(report.reason, 80)}${report.note ? ` (${short(report.note, 60)})` : ""}${link}`;
			if ([...lines, line].join("\n").length > 980) {
				lines.push(`- and ${reports.length - index} more`);
				break;
			}
			lines.push(line);
		}
		return lines.join("\n");
	}

	/** A link to everything about them, or nothing if the website is off. Discord may refuse buttons to localhost, so it's text. */
	function getHistoryLink(entry: DbBlacklistEntry) {
		const link = WebsiteLinkUtils.getPlayerLink(entry.id);
		return link ? [{ name: "Full history", value: `[Open ${escapeMarkdown(entry.ign)} on the website](${link})` }] : [];
	}

	/** Every approved report about a player, newest first. */
	function getApprovedReports(entry: DbBlacklistEntry) {
		return [getSource(entry), ...getHistory(entry)].filter(Boolean).reverse();
	}

	function getMatchView(entry: DbBlacklistEntry, account: DbBlacklistAccount) {
		const reports = getApprovedReports(entry);
		const application = getApplication(account.guildId, account.userId);
		return {
			embeds: [new EmbedBuilder()
				.setTitle(`Is this ${escapeMarkdown(entry.ign)}?`)
				.setDescription(`${userMention(account.userId)}${application?.username ? ` (${escapeMarkdown(application.username)})` : ""}${application?.answer ? `\nName on their application: ${escapeMarkdown(application.answer)}` : ""}\n\n${bold(`Why ${escapeMarkdown(entry.ign)} is on the blacklist`)}\n${getCategoryNames(entry.categories).join(", ")}\n${describeReason(entry.reason)}`)
				.addFields(...(reports.length ? [{ name: `Reports about them (${reports.length})`, value: listReports(reports) }] : []), ...getHistoryLink(entry))],
			components: [row(
				button(`${SAME_ID}:${account.id}`, "Yes, keep them out", ButtonStyle.Danger),
				button(`${DIFFERENT_ID}:${account.id}`, "No, let them in", ButtonStyle.Secondary)
			)],
		};
	}

	/** One player, or the names that look like it. */
	export function getFindView(store: Store, member: GuildMember, name: string) {
		const guildId = store.guild.id;
		const entry = findByName(guildId, name.trim());
		if (!entry) {
			const similar = getEntries(guildId).filter(({ ignKey }) => ignKey.includes(toKey(name.trim()))).slice(0, 10);
			return {
				content: `${bold(escapeMarkdown(name.trim()))} isn't on the blacklist.${similar.length ? ` These look like it: ${similar.map(({ ign }) => bold(escapeMarkdown(ign))).join(", ")}.` : ""}`,
				allowedMentions: { parse: [] as [] },
			};
		}
		const accounts = getAccounts(guildId).filter(account => account.entryId === entry.id && account.status === AccountStatus.Same);
		const history = getHistory(entry);
		const added = `<t:${Math.floor(Number(entry.time) / 1000)}:D>`;
		return {
			embeds: [new EmbedBuilder()
				.setTitle(escapeMarkdown(entry.ign))
				.setDescription(describeReason(entry.reason))
				.addFields(
					{ name: "Categories", value: getCategoryNames(entry.categories).join(", ") || "None yet" },
					...(entry.guildName ? [{ name: "Guild", value: escapeMarkdown(entry.guildName) }] : []),
					...(entry.messageId ? [{ name: "Report", value: messageLink(entry.channelId, entry.messageId, guildId) }] : []),
					...(history.length ? [{ name: `Also reported for (${history.length})`, value: listReports(history) }] : []),
					...(accounts.length ? [{ name: "Their Discord", value: accounts.slice(0, 20).map(({ userId }) => userMention(userId)).join(" ") }] : []),
					{
						name: entry.reporterName ? "Approved by" : "Added by",
						value: `${userMention(entry.addedBy)}, ${added}${entry.reporterName ? `. Reported by ${escapeMarkdown(entry.reporterName)}` : ""}`,
					},
					...getHistoryLink(entry)
				)],
			components: canReview(store, member)
				? [row(button(`${EDIT_ID}:${entry.id}`, "Edit", ButtonStyle.Primary), button(`${REMOVE_ID}:${entry.id}`, "Take off the blacklist", ButtonStyle.Danger))]
				: [],
		};
	}

	export function getListView(guildId: Snowflake, page: number) {
		const entries = getEntries(guildId);
		const pages = Math.max(1, Math.ceil(entries.length / PAGE_LENGTH));
		const shown = Math.min(Math.max(page, 0), pages - 1);
		const lines = entries.slice(shown * PAGE_LENGTH, (shown + 1) * PAGE_LENGTH)
			.map(({ ign, guildName, categories, reason }) => `- ${bold(escapeMarkdown(ign))}${guildName ? ` (${escapeMarkdown(guildName)})` : ""}, ${getCategoryNames(categories).join(", ") || "no category"}: ${escapeMarkdown(truncate(reason.replace(/\s+/g, " "), { length: 60 }))}`);
		return {
			embeds: [new EmbedBuilder()
				.setTitle(`Blacklist (${entries.length})`)
				.setDescription(lines.join("\n").substring(0, 4096) || "Nobody is on the blacklist.")
				.setFooter(pages > 1 ? { text: `Page ${shown + 1} of ${pages}` } : null)],
			components: pages > 1 ? [row(
				button(`${PAGE_ID}:${shown - 1}`, "Previous", ButtonStyle.Secondary).setDisabled(shown === 0),
				button(`${PAGE_ID}:${shown + 1}`, "Next", ButtonStyle.Secondary).setDisabled(shown === pages - 1)
			)] : [],
		};
	}

	/** Links stay clickable, but can't pretend to go somewhere else. */
	const describeReason = (reason: string) => reason.split(/(https?:\/\/[^\s<>()[\]]+)/)
		.map((part, index) => (index % 2 ? part : escapeMarkdown(part))).join("").substring(0, 3500);

	function button(customId: string, label: string, style: ButtonStyle) {
		return new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style);
	}

	function row(...buttons: ButtonBuilder[]) {
		return new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
	}
}
