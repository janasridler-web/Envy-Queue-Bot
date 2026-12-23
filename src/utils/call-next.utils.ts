import {
	ActionRowBuilder,
	bold,
	ButtonBuilder,
	ButtonStyle,
	type GuildMember,
	type GuildTextBasedChannel,
	type MessageCreateOptions,
	MessageFlags,
	type Snowflake,
	userMention,
} from "discord.js";
import { and, eq, gt, lte } from "drizzle-orm";

import { db } from "../db/db.ts";
import { ACCEPTED_CALL_TABLE, ACTIVE_CALL_TABLE, type DbAcceptedCall, type DbActiveCall, type DbMember, type DbQueue } from "../db/schema.ts";
import { Store } from "../db/store.ts";
import { MemberRemovalReason, MissedType } from "../types/db.types.ts";
import type { ButtonInteraction, ModalInteraction } from "../types/interaction.types.ts";
import { AdminUtils } from "./admin.utils.ts";
import { ClientUtils } from "./client.utils.ts";
import { DisplayUtils } from "./display.utils.ts";
import { HoldUtils } from "./hold.utils.ts";
import { MemberUtils } from "./member.utils.ts";
import { StatisticsUtils } from "./statistics.utils.ts";
import { escapeMarkdown, queueMention } from "./string.utils.ts";

const MINUTE_MS = 60_000n;
// How long "Put back" works and /positions shows the channel
const ACCEPTED_MINUTES = 30n;

type Outcome = "accepted" | "declined" | "missed" | "gone";

/**
 * Calls are stored in the database, so they survive a restart.
 * They are answered with buttons, and unanswered ones are expired by `WaitlistUtils`.
 */
export namespace CallNextUtils {
	export const ACCEPT_ID = "call-accept";
	export const DECLINE_ID = "call-decline";
	export const PUT_BACK_ID = "call-put-back";

	// Lets the result of a call be shown only to the leader. Lost on restart, then the channel is used instead.
	const leaderInteractions = new Map<bigint, ModalInteraction>();

	// The "Go to channel" message of people on their way, so it can be changed if they're put back
	const acceptedInteractions = new Map<bigint, ButtonInteraction>();

	export function getActiveCall(guildId: Snowflake, queueId: bigint) {
		return db.select().from(ACTIVE_CALL_TABLE)
			.where(and(eq(ACTIVE_CALL_TABLE.guildId, guildId), eq(ACTIVE_CALL_TABLE.queueId, queueId)))
			.get();
	}

	export function isBeingCalled(guildId: Snowflake, userId: Snowflake) {
		return Boolean(db.select().from(ACTIVE_CALL_TABLE)
			.where(and(eq(ACTIVE_CALL_TABLE.guildId, guildId), eq(ACTIVE_CALL_TABLE.userId, userId)))
			.get());
	}

	/** Deleting the row is what decides who ends the call, so it can only end once. */
	function claim(guildId: Snowflake, callId: bigint) {
		return db.delete(ACTIVE_CALL_TABLE)
			.where(and(eq(ACTIVE_CALL_TABLE.guildId, guildId), eq(ACTIVE_CALL_TABLE.id, callId)))
			.returning().get();
	}

	function getById(guildId: Snowflake, callId: bigint) {
		return db.select().from(ACTIVE_CALL_TABLE)
			.where(and(eq(ACTIVE_CALL_TABLE.guildId, guildId), eq(ACTIVE_CALL_TABLE.id, callId)))
			.get();
	}

	/** Finds who is next, or says why nobody can be called. */
	export function findNext(store: Store, queue: DbQueue, caller: GuildMember): { member?: DbMember, problem?: string } {
		const existing = getActiveCall(store.guild.id, queue.id);
		if (existing) {
			return { problem: `${userMention(existing.userId)} has already been called. Deadline: ${relative(existing.expiresAt)}.` };
		}
		const members = [...store.dbMembers().filter(member => member.queueId === queue.id).values()];
		if (!members.length) return { problem: "The queue is empty." };

		const available = members.filter(member => !HoldUtils.getHold(store.guild.id, member.userId));
		if (!available.length) return { problem: "Everyone in this queue is holding for someone right now." };

		const member = available.find(member => member.userId !== caller.id);
		if (member) return { member };
		// Lets an admin try it out on their own
		if (AdminUtils.isAdmin(store, caller)) return { member: available[0] };
		return { problem: "You're the only person who can be called, and you can't call yourself." };
	}

	export async function callNext(inter: ModalInteraction, queue: DbQueue, gameChannel: string) {
		const store = new Store(inter.guild);
		const channel = inter.channel as GuildTextBasedChannel;
		const { member, problem } = findNext(store, queue, inter.member);
		if (problem) {
			await inter.respond(problem);
			return;
		}

		const call = db.insert(ACTIVE_CALL_TABLE).values({
			guildId: store.guild.id,
			queueId: queue.id,
			memberId: member.id,
			userId: member.userId,
			queueName: queue.name,
			calledBy: inter.member.id,
			gameChannel,
			messageChannelId: channel.id,
			expiresAt: BigInt(Date.now()) + queue.callTimeoutMinutes * MINUTE_MS,
		}).returning().get();
		leaderInteractions.set(call.id, inter);

		try {
			const message = await channel.send({
				content:
					`${userMention(call.userId)} A spot is available in the ${queueMention(queue)} queue!\n\n` +
					`Press ${bold("On my way")} to see which channel to go to. If you don't answer ${relative(call.expiresAt)}, you will be removed from this queue.\n\n` +
					`Called by: ${userMention(call.calledBy)}`,
				components: [buttonRow(
					button(`${ACCEPT_ID}:${call.id}`, "On my way", ButtonStyle.Success),
					button(`${DECLINE_ID}:${call.id}`, "Can't make it", ButtonStyle.Danger),
				)],
				allowedMentions: { parse: [], users: [call.userId] },
			});
			const updated = db.update(ACTIVE_CALL_TABLE)
				.set({ messageId: message.id })
				.where(eq(ACTIVE_CALL_TABLE.id, call.id))
				.returning().get();
			// They may have left the queue while the message was being sent
			if (!updated) await message.delete().catch(() => null);
		}
		catch (error) {
			console.error("Failed to notify next player:", error);
			claim(store.guild.id, call.id);
			leaderInteractions.delete(call.id);
			await inter.respond("I couldn't post in this channel, so nobody was called.");
			return;
		}

		DisplayUtils.requestDisplayUpdate({ store, queueId: queue.id });
		await inter.respond(`Called ${userMention(call.userId)}. You'll see their answer here.`);
	}

	// ====================================================================
	//                          Answering a call
	// ====================================================================

	export async function answer(inter: ButtonInteraction, callId: bigint, accepted: boolean) {
		const store = new Store(inter.guild);
		const pending = getById(store.guild.id, callId);
		if (!pending) {
			await inter.respond({ content: "This call is already finished.", ephemeral: true });
			return;
		}
		if (pending.userId !== inter.user.id) {
			await inter.respond({ content: "This call isn't for you.", ephemeral: true });
			return;
		}

		const call = claim(store.guild.id, callId);
		const queue = store.dbQueues().get(call.queueId);
		const member = store.dbMembers().get(call.memberId);
		let acceptedId: bigint;
		if (accepted && member) {
			acceptedId = db.insert(ACCEPTED_CALL_TABLE).values({
				guildId: call.guildId,
				queueId: call.queueId,
				userId: call.userId,
				calledBy: call.calledBy,
				gameChannel: call.gameChannel,
				message: member.message,
				positionTime: member.positionTime,
				joinTime: member.joinTime,
				priorityOrder: member.priorityOrder,
				expiresAt: BigInt(Date.now()) + ACCEPTED_MINUTES * MINUTE_MS,
			}).returning().get().id;
		}

		await inter.respond({
			content: accepted
				? `Go to channel ${bold(escapeMarkdown(call.gameChannel))} for ${bold(escapeMarkdown(call.queueName))}. You're off this queue and the leader, ${userMention(call.calledBy)}, knows you're coming.\nNeed the channel again? Use \`/positions\`.`
				: "No problem. You've been removed from this queue.",
			ephemeral: true,
		});
		if (acceptedId) acceptedInteractions.set(acceptedId, inter);

		if (queue && member) {
			await MemberUtils.deleteMembers({
				store,
				queues: [queue],
				reason: MemberRemovalReason.Left,
				by: { userId: call.userId },
			});
		}
		await deleteCallMessage(store, call);
		await tellLeader(store, call, accepted ? "accepted" : "declined", acceptedId);
	}

	/** Called on a timer. */
	export async function expireCalls() {
		const expired = db.select().from(ACTIVE_CALL_TABLE).where(lte(ACTIVE_CALL_TABLE.expiresAt, BigInt(Date.now()))).all();
		for (const { id, guildId } of expired) {
			const guild = await ClientUtils.getGuild(guildId);
			if (!guild) continue;
			const call = claim(guildId, id);
			if (!call) continue; // answered in the meantime

			const store = new Store(guild);
			const queue = store.dbQueues().get(call.queueId);
			if (queue && store.dbMembers().get(call.memberId)) {
				await MemberUtils.deleteMembers({
					store,
					queues: [queue],
					reason: MemberRemovalReason.Kicked,
					by: { userId: call.userId },
					force: true,
					quiet: true,
				});
				await StatisticsUtils.recordMissed(store, MissedType.Call, call.userId, [queue], call.calledBy);
				const jsMember = await store.jsMember(call.userId);
				await jsMember?.send(`You didn't answer a call in time, so you were removed from the ${queueMention(queue)} queue in ${bold(escapeMarkdown(guild.name))}. You can join again any time.`).catch(() => null);
			}
			await deleteCallMessage(store, call);
			await tellLeader(store, call, "missed");
		}
	}

	/** After a restart nobody could have pressed anything, so give open calls their full time again. */
	export function extendCallsAfterRestart() {
		for (const call of db.select().from(ACTIVE_CALL_TABLE).all()) {
			const guild = new Store({ id: call.guildId } as any);
			const minutes = guild.dbQueues().get(call.queueId)?.callTimeoutMinutes ?? 5n;
			db.update(ACTIVE_CALL_TABLE)
				.set({ expiresAt: BigInt(Date.now()) + minutes * MINUTE_MS })
				.where(eq(ACTIVE_CALL_TABLE.id, call.id)).run();
		}
	}

	// ====================================================================
	//                          Ending a call early
	// ====================================================================

	/** Used by `Store` when a queue is deleted, or a called member leaves or is pulled. */
	export function cancelCall(store: Store, queueId: bigint, memberId?: bigint) {
		const active = getActiveCall(store.guild.id, queueId);
		if (!active) return;
		if (memberId !== undefined && active.memberId !== memberId) return;

		const call = claim(store.guild.id, active.id);
		setImmediate(async () => {
			try {
				const freshStore = new Store(store.guild);
				DisplayUtils.requestDisplayUpdate({ store: freshStore, queueId });
				await deleteCallMessage(freshStore, call);
				await tellLeader(freshStore, call, "gone");
			}
			catch (error) {
				console.error("Failed to clean up call:", error);
			}
		});
	}

	export async function cancelActiveCall(store: Store, queue: DbQueue, cancelledBy: GuildMember): Promise<string> {
		const active = getActiveCall(store.guild.id, queue.id);
		if (!active) return "There is no active call to cancel.";
		if (active.calledBy !== cancelledBy.id && !AdminUtils.isAdmin(store, cancelledBy)) {
			return "Only the person who made the call or an admin can cancel it.";
		}

		const call = claim(store.guild.id, active.id);
		leaderInteractions.delete(call.id);
		DisplayUtils.requestDisplayUpdate({ store: new Store(store.guild), queueId: queue.id });

		const channel = await store.jsChannel(call.messageChannelId) as GuildTextBasedChannel;
		await channel?.messages.edit(call.messageId, {
			content:
				`**Call Cancelled**\n\n` +
				`Player: ${userMention(call.userId)}\n` +
				`Queue: ${bold(escapeMarkdown(call.queueName))}\n` +
				`Called by: ${userMention(call.calledBy)}\n` +
				`Cancelled by: ${userMention(cancelledBy.id)}\n\n` +
				`The player retains their position in the queue.`,
			components: [],
			allowedMentions: { parse: [] },
		}).catch(() => null);

		return "The active call has been cancelled.";
	}

	// ====================================================================
	//                            After accepting
	// ====================================================================

	export async function putBack(inter: ButtonInteraction, acceptedId: bigint) {
		const store = new Store(inter.guild);
		const where = and(eq(ACCEPTED_CALL_TABLE.guildId, store.guild.id), eq(ACCEPTED_CALL_TABLE.id, acceptedId));
		const accepted = db.select().from(ACCEPTED_CALL_TABLE).where(where).get();
		if (!accepted) {
			await inter.respond({ content: "This has already been used or has expired.", ephemeral: true });
			return;
		}
		if (accepted.calledBy !== inter.user.id && !AdminUtils.isAdmin(store, inter.member)) {
			await inter.respond({ content: "Only the person who made the call or an admin can do that.", ephemeral: true });
			return;
		}

		db.delete(ACCEPTED_CALL_TABLE).where(where).run();
		store.insertMember({
			guildId: accepted.guildId,
			queueId: accepted.queueId,
			userId: accepted.userId,
			message: accepted.message,
			positionTime: accepted.positionTime,
			joinTime: accepted.joinTime,
			priorityOrder: accepted.priorityOrder,
			confirmedTime: BigInt(Date.now()),
		});

		const content = `${userMention(accepted.userId)} has their old spot back.`;
		if (inter.message.flags.has(MessageFlags.Ephemeral)) {
			await inter.update({ content, components: [] });
		}
		else {
			await inter.respond({ content, ephemeral: true });
			await inter.message.delete().catch(() => null);
		}

		DisplayUtils.requestDisplayUpdate({ store, queueId: accepted.queueId });
		const queue = store.dbQueues().get(accepted.queueId);
		await tellPutBack(store, queue, accepted);
		await MemberUtils.modifyMemberRoles(store, accepted.userId, queue.roleInQueueId, "add");
	}

	/** Swaps their "Go to channel" message. Discord allows that for 15 minutes, and not after a restart. Then they get a DM. */
	async function tellPutBack(store: Store, queue: DbQueue, accepted: DbAcceptedCall) {
		const position = [...store.dbMembers().filter(member => member.queueId === queue.id).values()]
			.findIndex(member => member.userId === accepted.userId) + 1;
		const content =
			`You've been put back in your original position in the ${queueMention(queue)} queue, because the party didn't work out. ` +
			`You don't need to go to the channel any more. You're number ${position}.`;

		const inter = acceptedInteractions.get(accepted.id);
		acceptedInteractions.delete(accepted.id);
		try {
			if (!inter) throw new Error("No message to change");
			await (inter as any).editReply({ content, components: [] });
		}
		catch {
			const jsMember = await store.jsMember(accepted.userId);
			await jsMember?.send(content).catch(() => null);
		}
	}

	/** Calls someone accepted recently, for looking up the channel again. */
	export function getAccepted(guildId: Snowflake, userId: Snowflake) {
		return db.select().from(ACCEPTED_CALL_TABLE).where(and(
			eq(ACCEPTED_CALL_TABLE.guildId, guildId),
			eq(ACCEPTED_CALL_TABLE.userId, userId),
			gt(ACCEPTED_CALL_TABLE.expiresAt, BigInt(Date.now()))
		)).all();
	}

	export function deleteOldAccepted() {
		db.delete(ACCEPTED_CALL_TABLE).where(lte(ACCEPTED_CALL_TABLE.expiresAt, BigInt(Date.now()))).returning().all()
			.forEach(accepted => acceptedInteractions.delete(accepted.id));
	}

	// ====================================================================
	//                               Helpers
	// ====================================================================

	/**
	 * Shows the leader how a call ended, where only they can see it.
	 * Discord allows that for 15 minutes after they press the button, and not after a restart. Then it goes in the channel.
	 */
	async function tellLeader(store: Store, call: DbActiveCall, outcome: Outcome, acceptedId?: bigint) {
		const inter = leaderInteractions.get(call.id);
		leaderInteractions.delete(call.id);

		const jsMember = await store.jsMember(call.userId);
		const player = userMention(call.userId) + (jsMember ? ` (${escapeMarkdown(jsMember.user.username)})` : "");
		const queueName = bold(escapeMarkdown(call.queueName));
		const text = {
			accepted: `✅ ${player} is on the way to ${queueName}`,
			declined: `❌ ${player} can't make it to ${queueName} and has been removed from this queue.`,
			missed: `❌ ${player} didn't answer the call for ${queueName} and has been removed from this queue.`,
			gone: `❌ ${player} is no longer in the ${queueName} queue, so the call has ended.`,
		}[outcome];
		const components = acceptedId
			? [buttonRow(button(`${PUT_BACK_ID}:${acceptedId}`, "Put back (party didn't work out)", ButtonStyle.Secondary))]
			: [];

		if (inter) {
			try {
				await (inter as any).followUp({
					content: outcome === "accepted" ? `${text}, channel ${bold(escapeMarkdown(call.gameChannel))}.` : text,
					components,
					ephemeral: true,
					allowedMentions: { parse: [] },
				});
				await inter.deleteReply().catch(() => null); // the "Called ..." message is out of date now
				return;
			}
			catch {
				// too late for a private message
			}
		}
		const channel = await store.jsChannel(call.messageChannelId) as GuildTextBasedChannel;
		await channel?.send({
			content: `${userMention(call.calledBy)} ${text}${outcome === "accepted" ? "." : ""}`,
			components,
			allowedMentions: { parse: [], users: [call.calledBy] },
		} as MessageCreateOptions).catch(() => null);
	}

	async function deleteCallMessage(store: Store, call: DbActiveCall) {
		if (!call.messageId) return;
		const channel = await store.jsChannel(call.messageChannelId) as GuildTextBasedChannel;
		await channel?.messages.delete(call.messageId).catch(() => null);
	}

	function relative(ms: bigint) {
		return `<t:${ms / 1000n}:R>`;
	}

	function button(customId: string, label: string, style: ButtonStyle) {
		return new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style);
	}

	function buttonRow(...buttons: ButtonBuilder[]) {
		return new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
	}
}
