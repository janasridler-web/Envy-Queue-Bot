import { type Guild, type GuildMember, messageLink, PermissionFlagsBits } from "discord.js";

import { Store } from "../db/store.ts";
import { AccountStatus, ApplicationStatus, ReportStatus } from "../types/db.types.ts";
import { ApplicationUtils } from "../utils/application.utils.ts";
import { GuildBlacklistUtils } from "../utils/guild-blacklist.utils.ts";
import { type Action, ActionError, type Context, getPostableChannel, record, toId, toUserId } from "./context.ts";
import { BLACKLIST_SETTINGS, describeSettings, parseSettings, readSettings } from "./settings.ts";
import { Names } from "./state.ts";

/** Everything on the Blacklist page. Every bot admin can see it, but only reviewers can change it. */
export async function getBlacklist(guild: Guild, viewer: GuildMember) {
	buildBlacklist(guild, viewer); // starts looking up any new names
	await Names.settle(1500);
	return buildBlacklist(guild, viewer);
}

function buildBlacklist(guild: Guild, viewer: GuildMember) {
	const store = new Store(guild);
	const canSetUp = GuildBlacklistUtils.canSetUp(viewer);
	const entries = GuildBlacklistUtils.getEntries(guild.id);
	const accounts = GuildBlacklistUtils.getAccounts(guild.id);
	const link = ({ channelId, messageId }: { channelId: string, messageId: string }) => (messageId ? messageLink(channelId, messageId, guild.id) : null);
	const name = (userId: string) => userId && Names.get(guild, userId).name;
	// People who applied aren't in the server yet
	const getTag = (userId: string) => (Names.get(guild, userId).tag === userId ? GuildBlacklistUtils.getApplication(guild.id, userId)?.username : Names.get(guild, userId).tag);
	const getName = (userId: string) => (Names.get(guild, userId).tag === userId ? getTag(userId) : null) ?? name(userId);
	const describeReport = (report: ReturnType<typeof GuildBlacklistUtils.getReports>[number]) => ({
		id: String(report.id),
		ign: report.ign,
		reason: report.reason,
		guild: report.guildName,
		discord: name(report.userId),
		reporter: report.reporterName,
		time: Number(report.time),
		link: link(report),
		witnesses: report.witnesses.map(name),
		by: name(report.decidedBy),
		note: report.note,
	});
	return {
		canReview: GuildBlacklistUtils.canReview(store, viewer),
		canSetUp,
		isSetUp: GuildBlacklistUtils.isSetUp(store),
		applicationProblem: store.dbGuild().applicationsToggle ? ApplicationUtils.getProblem(guild.id) : null,
		categories: GuildBlacklistUtils.CATEGORIES,
		fields: canSetUp ? describeSettings(BLACKLIST_SETTINGS, guild) : [],
		settings: canSetUp ? readSettings(BLACKLIST_SETTINGS, store.dbGuild()) : {},
		reports: GuildBlacklistUtils.getReports(guild.id, ReportStatus.Waiting).map(report => ({
			...describeReport(report),
			applicants: report.userId ? [] : GuildBlacklistUtils.getApplicants(guild.id, report.ignKey).map(userId => getName(userId)),
			listed: entries.find(({ ignKey }) => ignKey === report.ignKey)?.categories,
			others: GuildBlacklistUtils.getOtherReports(report).map(other => ({ ...describeReport(other), status: other.status, categories: other.categories })),
		})),
		declined: GuildBlacklistUtils.getReports(guild.id, ReportStatus.Declined).map(describeReport),
		matches: accounts.filter(account => account.status === AccountStatus.Possible).map(account => {
			const entry = entries.find(({ id }) => id === account.entryId);
			const application = GuildBlacklistUtils.getApplication(guild.id, account.userId);
			return { id: String(account.id), name: getName(account.userId), tag: getTag(account.userId), answer: application?.answer, isApplying: application?.status === ApplicationStatus.Submitted, ign: entry.ign, reason: entry.reason };
		}),
		entries: entries.map(entry => ({
			id: String(entry.id),
			ign: entry.ign,
			reason: entry.reason,
			guild: entry.guildName,
			categories: entry.categories,
			reporter: entry.reporterName,
			by: name(entry.addedBy),
			time: Number(entry.time),
			link: link(entry),
			witnesses: GuildBlacklistUtils.getSource(entry)?.witnesses.map(name) ?? [],
			firstCategories: GuildBlacklistUtils.getSource(entry)?.categories ?? [],
			history: GuildBlacklistUtils.getHistory(entry).map(report => ({ ...describeReport(report), categories: report.categories })),
			accounts: accounts.filter(account => account.entryId === entry.id && account.status === AccountStatus.Same)
				.map(account => ({ id: String(account.id), name: getName(account.userId) })),
			others: accounts.filter(account => account.entryId === entry.id && account.status === AccountStatus.Different)
				.map(account => ({ id: String(account.id), name: getName(account.userId) })),
		})),
		removed: GuildBlacklistUtils.getRemoved(guild.id).map(player => ({
			id: String(player.id),
			ign: player.ign,
			reason: player.reason,
			categories: player.categories,
			discord: player.userIds.map(getName),
			by: name(player.removedBy),
			time: Number(player.time),
		})),
	};
}

/** For choosing which question on the join form has the name. Only for server administrators. */
export async function getApplicationSettings(guild: Guild, viewer: GuildMember) {
	if (!GuildBlacklistUtils.canSetUp(viewer)) throw new ActionError(SET_UP_ERROR);
	return await ApplicationUtils.getSettings(new Store(guild));
}

/** The page for members. It says what players did, but never who reported, saw or approved it, or which Discord account is theirs. */
export function getBlacklistForMembers(guild: Guild) {
	return {
		categories: GuildBlacklistUtils.CATEGORIES,
		entries: GuildBlacklistUtils.getEntries(guild.id).map(entry => ({
			id: String(entry.id),
			ign: entry.ign,
			guild: entry.guildName,
			categories: entry.categories,
			reason: entry.reason,
			time: Number(entry.time),
			firstCategories: GuildBlacklistUtils.getSource(entry)?.categories ?? [],
			history: GuildBlacklistUtils.getHistory(entry).map(({ id, reason, guildName, categories, time }) => ({ id: String(id), reason, guild: guildName, categories, time: Number(time) })),
		})),
	};
}

const SET_UP_ERROR = "Only people with Discord's Administrator permission can change this.";

const review = (action: Action): Action => context => {
	GuildBlacklistUtils.verifyCanReview(context.store, context.admin);
	return action(context);
};

const readPlayer = ({ body }: Context) => ({
	ign: body.ign,
	reason: body.reason,
	guildName: body.guild,
	categories: body.categories,
	userIds: body.userId ? [toUserId(body.userId)] : [],
});

// The change log entries are added by GuildBlacklistUtils, so that changes made in Discord are there too
export const BLACKLIST_ACTIONS: Record<string, Action> = {
	approveReport: review(async ({ store, admin, body }) => {
		const { report, isNew } = await GuildBlacklistUtils.approve(store, admin, toId(body.id), body.categories);
		return { message: isNew ? `${report.ign} is on the blacklist now` : `Added the report to ${report.ign}'s history` };
	}),
	declineReport: review(async ({ store, admin, body }) => {
		const report = await GuildBlacklistUtils.decline(store, admin, toId(body.id), body.note);
		return { message: `Declined the report about ${report.ign}` };
	}),
	deleteDeclined: review(async ({ store, admin, body }) => {
		const reports = await GuildBlacklistUtils.deleteDeclined(store, admin, body.id === undefined ? undefined : toId(body.id));
		return { message: body.id === undefined ? "Deleted the declined reports" : `Deleted the report about ${reports[0].ign}` };
	}),
	addPlayer: review(async context => {
		const entry = await GuildBlacklistUtils.add(context.store, context.admin, readPlayer(context));
		return { message: `${entry.ign} is on the blacklist now` };
	}),
	savePlayer: review(async context => {
		const entry = await GuildBlacklistUtils.edit(context.store, context.admin, toId(context.body.id), readPlayer(context));
		return { message: `Saved ${entry.ign}` };
	}),
	removePlayer: review(async ({ store, admin, body }) => {
		const entry = await GuildBlacklistUtils.remove(store, admin, toId(body.id));
		return { message: `${entry.ign} is off the blacklist` };
	}),
	removePlayerReport: review(async ({ store, admin, body }) => {
		const entry = GuildBlacklistUtils.removeFromHistory(store, admin, toId(body.id));
		return { message: `Removed the report from ${entry.ign}` };
	}),
	removePlayerAccount: review(async ({ store, admin, body }) => {
		const entry = GuildBlacklistUtils.removeAccount(store, admin, toId(body.id));
		return { message: `Removed the account from ${entry.ign}` };
	}),
	answerMatch: review(async ({ store, admin, body }) => {
		const { entry, name, isApplying } = await GuildBlacklistUtils.answerMatch(store, admin, toId(body.id), body.isSame === true);
		return { message: body.isSame === true ? `${name} can't use the queues${isApplying ? ". Reject their application in Discord if you don't want them to join" : ""}` : `${name} isn't ${entry.ign}, so they can use the queues` };
	}),
	undoMatch: review(async ({ store, admin, body }) => {
		const { name } = await GuildBlacklistUtils.undoAnswer(store, admin, toId(body.id));
		return { message: `Undone. ${name} is back in To review` };
	}),
	forgetPlayer: review(async ({ store, admin, body }) => {
		const removed = GuildBlacklistUtils.forget(store, admin, toId(body.id));
		return { message: `Forgot ${removed.ign}` };
	}),
	saveBlacklistSettings: async context => {
		const { guild, store, admin, body } = context;
		if (!GuildBlacklistUtils.canSetUp(admin)) throw new ActionError(SET_UP_ERROR);
		const changed = parseSettings(BLACKLIST_SETTINGS, store.dbGuild(), body.values, guild);
		if (!Object.keys(changed).length) return { message: "Nothing was changed" };
		const after = { ...store.dbGuild(), ...changed };
		if (!after.blacklistRoleId !== !after.blacklistReviewChannelId) throw new ActionError("Choose both the role and the channel for reports.");
		if (after.blacklistFormChannelId && !after.blacklistRoleId) throw new ActionError("Choose who reviews reports before posting the report button.");
		const needed = [PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AttachFiles];
		const reviewChannel = changed.blacklistReviewChannelId && await getPostableChannel(context, changed.blacklistReviewChannelId, needed);
		const formChannel = changed.blacklistFormChannelId ? await getPostableChannel(context, changed.blacklistFormChannelId, needed) : changed.blacklistFormChannelId;
		await GuildBlacklistUtils.setUp(store, { roleId: changed.blacklistRoleId, viewRoleId: changed.blacklistViewRoleId, reviewChannelId: changed.blacklistReviewChannelId, formChannel });
		record(context, "changed the blacklist settings");
		const isPublic = reviewChannel && reviewChannel.permissionsFor(guild.id)?.has(PermissionFlagsBits.ViewChannel);
		return { message: `Saved${isPublic ? `. Everyone can see #${reviewChannel.name}, so make it private or everyone can read the reports` : " the blacklist settings"}` };
	},
	saveApplications: async ({ store, admin, body }) => {
		if (!GuildBlacklistUtils.canSetUp(admin)) throw new ActionError(SET_UP_ERROR);
		if (body.isOn !== true) {
			ApplicationUtils.turnOff(store, admin);
			return { message: "Off. The saved names are deleted" };
		}
		const questions = (Array.isArray(body.questions) ? body.questions : []).filter(question => typeof question === "string" && question.length <= 300).slice(0, 10);
		if (!questions.length) throw new ActionError("Choose the question that asks for their name in the game.");
		const saved = await ApplicationUtils.turnOn(store, admin, questions);
		return { message: `On. Saved the names from ${saved} ${saved === 1 ? "application" : "applications"}` };
	},
	postReportForm: async context => {
		const { store, admin } = context;
		if (!GuildBlacklistUtils.canSetUp(admin)) throw new ActionError(SET_UP_ERROR);
		const { blacklistFormChannelId } = store.dbGuild();
		if (!blacklistFormChannelId) throw new ActionError("Choose a channel and save it first.");
		const formChannel = await getPostableChannel(context, blacklistFormChannelId, [PermissionFlagsBits.EmbedLinks]);
		await GuildBlacklistUtils.setUp(store, { formChannel });
		record(context, `posted the report button in #${formChannel.name}`);
		return { message: `Posted the report button in #${formChannel.name}` };
	},
};
