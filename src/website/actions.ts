import { type Guild, type GuildMember, PermissionFlagsBits } from "discord.js";
import { eq } from "drizzle-orm";
import { countBy } from "lodash-es";

import { db } from "../db/db.ts";
import { type DbQueue, GUILD_TABLE } from "../db/schema.ts";
import { Store } from "../db/store.ts";
import { MemberRemovalReason, Scope } from "../types/db.types.ts";
import { AwayUtils } from "../utils/away.utils.ts";
import { CallNextUtils } from "../utils/call-next.utils.ts";
import { DisplayUtils } from "../utils/display.utils.ts";
import { DurationUtils } from "../utils/duration.utils.ts";
import { AbstractError } from "../utils/error.utils.ts";
import { HoldUtils } from "../utils/hold.utils.ts";
import { MemberUtils } from "../utils/member.utils.ts";
import { QueueUtils } from "../utils/queue.utils.ts";
import { RestoreUtils } from "../utils/restore.utils.ts";
import { ACCESS_ACTIONS } from "./access.ts";
import { BLACKLIST_ACTIONS } from "./blacklist.ts";
import { type Action, ActionError, type ActionResult, type Context, getName, getPostableChannel, record, toId, toUserId } from "./context.ts";
import { AWAY_SETTINGS, BOT_SETTINGS, parseSettings, QUEUE_SETTINGS, SettingError } from "./settings.ts";

const MONTH_MINUTES = 30n * 24n * 60n;

const ACTIONS: Record<string, Action> = {
	call: callNext,
	cancelCall,
	putBack,
	move,
	remove,
	restore,
	addQueue,
	deleteQueue,
	saveQueue,
	saveBot,
	saveAway,
	postAwayForm,
	endHold,
	extendHold,
	...ACCESS_ACTIONS,
	...BLACKLIST_ACTIONS,
};

export async function runAction(guild: Guild, admin: GuildMember, body: Record<string, any>): Promise<ActionResult> {
	if (!Object.hasOwn(ACTIONS, body?.type)) throw new ActionError("I don't know how to do that.");
	const store = new Store(guild);
	store.dbGuild(); // make sure the row exists
	store.actorId = admin.id;
	try {
		return await ACTIONS[body.type]({ guild, store, admin, body });
	}
	catch (error) {
		// The bot's own messages for things that can't be done
		if (error instanceof AbstractError) throw new ActionError(error.message);
		throw error;
	}
}

function getQueue({ store, body }: Context) {
	const queue = store.dbQueues().get(toId(body.queueId));
	if (!queue) throw new ActionError("That queue has been deleted.");
	return queue;
}

function getMember({ store, body }: Context) {
	const member = store.dbMembers().get(toId(body.memberId));
	if (!member) throw new ActionError("They're no longer in that queue.");
	return { member, queue: store.dbQueues().get(member.queueId) };
}

// ====================================================================
//                                Calls
// ====================================================================

async function callNext(context: Context): Promise<ActionResult> {
	const { store, admin, body } = context;
	const queue = getQueue(context);
	const gameChannel = String(body.channel ?? "").trim().substring(0, 50);
	if (!gameChannel) throw new ActionError("Add the channel first.");
	if (CallNextUtils.getActiveCall(store.guild.id, queue.id)) throw new ActionError("Someone has already been called for this queue.");

	const { member, problem } = CallNextUtils.findNext(store, queue, admin);
	if (problem) throw new ActionError(problem);
	if (String(member.id) !== body.memberId) {
		throw new ActionError(`The queue just changed. ${await getName(store, member.userId)} is next now, so nobody was called.`);
	}

	const display = store.dbDisplays().find(display => display.queueId === queue.id);
	if (!display) throw new ActionError("This queue isn't shown in a Discord channel yet, so there's nowhere to ping them. Use /show there first.");
	const channel = await getPostableChannel(context, display.displayChannelId);

	const result = await CallNextUtils.callNextFromWebsite(store, queue, admin, channel, gameChannel);
	if (result.problem) throw new ActionError(result.problem);
	const name = await getName(store, result.call.userId);
	record(context, `called ${name} for ${queue.name}`);
	return { message: `Called ${name}` };
}

async function cancelCall(context: Context): Promise<ActionResult> {
	const { store, admin } = context;
	const queue = getQueue(context);
	const call = CallNextUtils.getActiveCall(store.guild.id, queue.id);
	if (!call) throw new ActionError("That call has already ended.");
	const name = await getName(store, call.userId);
	await CallNextUtils.cancelActiveCall(store, queue, admin);
	record(context, `cancelled the call to ${name} for ${queue.name}`);
	return { message: `Cancelled the call to ${name}` };
}

async function putBack(context: Context): Promise<ActionResult> {
	const { store, body } = context;
	const result = await CallNextUtils.putBackFromWebsite(store, toId(body.acceptedId));
	if (!result) throw new ActionError("It's too late to put them back.");
	const name = await getName(store, result.userId);
	record(context, `put ${name} back in ${result.queue.name}`);
	return { message: `${name} has their old spot back` };
}

// ====================================================================
//                               People
// ====================================================================

async function move(context: Context): Promise<ActionResult> {
	const { store, body } = context;
	const { member, queue } = getMember(context);
	const up = body.direction === "up";
	const members = [...store.dbMembers().filter(other => other.queueId === queue.id).values()];
	const index = members.findIndex(other => other.id === member.id);
	const other = members[index + (up ? -1 : 1)];
	if (!other) throw new ActionError(`They're already ${up ? "first" : "last"}.`);
	if (other.priorityOrder !== member.priorityOrder) {
		throw new ActionError("People with priority always come first, so they can't swap places.");
	}
	MemberUtils.moveMember(store, queue, member, index + (up ? 0 : 2));
	const name = await getName(store, member.userId);
	record(context, `moved ${name} ${up ? "up" : "down"} in ${queue.name}`);
	return {
		message: `Moved ${name} ${up ? "up" : "down"}`,
		undo: { type: "move", memberId: body.memberId, direction: up ? "down" : "up" },
	};
}

async function remove(context: Context): Promise<ActionResult> {
	const { store } = context;
	const { member, queue } = getMember(context);
	const name = await getName(store, member.userId);
	await MemberUtils.deleteMembers({
		store,
		queues: [queue],
		reason: MemberRemovalReason.Kicked,
		by: { userId: member.userId },
		force: true,
		quiet: true,
	});
	record(context, `removed ${name} from ${queue.name}`);
	const archived = store.dbArchivedMembers().find(row => row.queueId === queue.id && row.userId === member.userId);
	return { message: `Removed ${name} from ${queue.name}`, undo: { type: "restore", archivedId: String(archived.id) } };
}

async function restore(context: Context): Promise<ActionResult> {
	const { store, body } = context;
	let result;
	try {
		result = await RestoreUtils.restore(store, toId(body.archivedId));
	}
	catch (error) {
		throw new ActionError((error as Error).message);
	}
	const text = `${result.jsMember.displayName} to number ${result.position} in ${result.queue.name}`;
	record(context, `restored ${text}`);
	return { message: `Restored ${text}` };
}

async function endHold(context: Context): Promise<ActionResult> {
	const { store, body } = context;
	const userId = toUserId(body.userId);
	if (!HoldUtils.endHold(store, userId)) throw new ActionError("That hold has already ended.");
	const name = await getName(store, userId);
	record(context, `ended ${name}'s hold`);
	return { message: `Ended ${name}'s hold. They can be called again` };
}

async function extendHold(context: Context): Promise<ActionResult> {
	const { store, body } = context;
	const userId = toUserId(body.userId);
	const hold = HoldUtils.extendHold(store, userId);
	if (!hold) throw new ActionError("That hold has already ended.");
	const name = await getName(store, userId);
	const { holdMinutes } = store.dbGuild();
	record(context, `gave ${name}'s hold ${holdMinutes} more minutes`);
	const left = BigInt(Math.ceil((Number(hold.endsAt) - Date.now()) / 60_000));
	return { message: `${name}'s hold now has ${DurationUtils.format(left)} left` };
}

// ====================================================================
//                         Queues and settings
// ====================================================================

function checkName({ store }: Context, name: string, own?: DbQueue) {
	if (!name) throw new SettingError("General", "Add a name first.");
	if (store.dbQueues().some(queue => queue.id !== own?.id && queue.name.toLowerCase() === name.toLowerCase())) {
		throw new SettingError("General", "There's already a queue with that name.");
	}
}

async function addQueue(context: Context): Promise<ActionResult> {
	const { store, body } = context;
	const name = String(body.name ?? "").trim().substring(0, 100);
	checkName(context, name);
	const channel = body.channelId ? await getPostableChannel(context, String(body.channelId), [PermissionFlagsBits.EmbedLinks]) : null;
	const { insertedQueue } = await QueueUtils.insertQueue(store, { guildId: store.guild.id, name });
	if (channel) await DisplayUtils.insertDisplays(store, [insertedQueue], channel.id);
	record(context, `added the ${name} queue`);
	return { message: `Added ${name}` };
}

async function deleteQueue(context: Context): Promise<ActionResult> {
	const { store } = context;
	const queue = getQueue(context);
	store.deleteQueue({ id: queue.id });
	record(context, `deleted the ${queue.name} queue`);
	return { message: `Deleted ${queue.name}` };
}

function describeChanges(changed: Record<string, unknown>, groups: typeof QUEUE_SETTINGS) {
	return groups.flatMap(group => group.fields).filter(field => field.key in changed).map(field => field.label.toLowerCase()).join(", ");
}

async function saveQueue(context: Context): Promise<ActionResult> {
	const { guild, store, body } = context;
	const queue = getQueue(context);
	const changed = parseSettings(QUEUE_SETTINGS, queue, body.values, guild);
	if (!Object.keys(changed).length) return { message: "Nothing was changed" };
	if ("name" in changed) checkName(context, changed.name, queue);

	const after = { ...queue, ...changed };
	if ((changed.longQueueSize || changed.longQueueWaitMinutes) && !after.longQueueNote) {
		throw new SettingError("Long queue note", "Add the note to show.");
	}
	if (changed.longQueueNote && !after.longQueueSize && !after.longQueueWaitMinutes) {
		throw new SettingError("Long queue note", "Choose when to show the note: by number of people, longest wait, or both.");
	}
	if (changed.voiceOnlyToggle && store.dbMembers().some(member => member.queueId === queue.id)) {
		throw new SettingError("Voice", "Empty the queue before limiting it to a voice channel.");
	}

	await QueueUtils.updateQueues(store, [queue], changed);
	record(context, `changed ${queue.name}: ${describeChanges(changed, QUEUE_SETTINGS)}`);
	let message = `Saved settings for ${after.name}`;

	if (changed.holdRoleId) {
		const role = guild.roles.cache.get(changed.holdRoleId);
		const me = await guild.members.fetchMe();
		if (!role?.mentionable && !me.permissions.has(PermissionFlagsBits.MentionEveryone)) {
			message += `. The ping won't notify anyone until "Allow anyone to @mention this role" is on for ${role?.name ?? "that role"}`;
		}
	}
	return { message };
}

async function saveBot(context: Context): Promise<ActionResult> {
	const { guild, store, body } = context;
	const changed = parseSettings(BOT_SETTINGS, store.dbGuild(), body.values, guild);
	if (!Object.keys(changed).length) return { message: "Nothing was changed" };

	if ("holdIntervalMinutes" in changed && !(changed.holdIntervalMinutes > 0n && changed.holdIntervalMinutes <= MONTH_MINUTES)) {
		throw new SettingError("Holds", "Use a time up to 30 days for how long a used hold takes to come back, like 12h or 3d.");
	}
	for (const key of ["readyCheckChannelId", "logChannelId"]) {
		if (changed[key]) await getPostableChannel(context, changed[key], [PermissionFlagsBits.EmbedLinks]);
	}
	const update = { ...changed };
	if (update.logChannelId && !store.dbGuild().logScope) update.logScope ??= Scope.All;
	db.update(GUILD_TABLE).set(update).where(eq(GUILD_TABLE.guildId, guild.id)).run();

	if (update.maxHolds === 0n) {
		Object.keys(countBy(HoldUtils.getRecentHolds(guild.id, MONTH_MINUTES).filter(hold => hold.active), hold => hold.userId))
			.forEach(userId => HoldUtils.endHold(store, userId));
	}
	if ("maxHolds" in update) {
		DisplayUtils.requestDisplaysUpdate({ store, queueIds: store.dbQueues().map(queue => queue.id) });
	}
	record(context, `changed the bot settings: ${describeChanges(changed, BOT_SETTINGS)}`);
	return { message: "Saved bot settings" };
}

async function saveAway(context: Context): Promise<ActionResult> {
	const { guild, store, body } = context;
	const changed = parseSettings(AWAY_SETTINGS, store.dbGuild(), body.values, guild);
	if (!("awayChannelId" in changed)) return { message: "Nothing was changed" };
	if (!changed.awayChannelId) {
		await AwayUtils.setChannel(store);
		record(context, "removed the absence form");
		return { message: "Removed the form. People can still use /away add" };
	}
	return await postForm(context, changed.awayChannelId);
}

/** For when the form's message was deleted, or has been pushed up by other messages. */
async function postAwayForm(context: Context): Promise<ActionResult> {
	const { awayChannelId } = context.store.dbGuild();
	if (!awayChannelId) throw new ActionError("Choose a channel and save it first.");
	return await postForm(context, awayChannelId);
}

async function postForm(context: Context, channelId: string): Promise<ActionResult> {
	const channel = await getPostableChannel(context, channelId, [PermissionFlagsBits.EmbedLinks]);
	await AwayUtils.setChannel(context.store, channel);
	record(context, `posted the absence form in #${channel.name}`);
	return { message: `Posted the form in #${channel.name}` };
}
