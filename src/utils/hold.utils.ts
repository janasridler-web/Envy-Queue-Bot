import {
	ActionRowBuilder,
	bold,
	ButtonBuilder,
	ButtonStyle,
	type GuildTextBasedChannel,
	roleMention,
	type Snowflake,
	userMention,
	UserSelectMenuBuilder,
	type UserSelectMenuInteraction,
} from "discord.js";
import { and, desc, eq, gt, lte } from "drizzle-orm";
import { uniq } from "lodash-es";

import { db } from "../db/db.ts";
import { type DbHoldRequest, type DbQueue, HOLD_REQUEST_TABLE, HOLD_TABLE, MEMBER_TABLE } from "../db/schema.ts";
import { Store } from "../db/store.ts";
import type { ButtonInteraction, ModalInteraction } from "../types/interaction.types.ts";
import { AdminUtils } from "./admin.utils.ts";
import { CallNextUtils } from "./call-next.utils.ts";
import { ClientUtils } from "./client.utils.ts";
import { DisplayUtils } from "./display.utils.ts";
import { DurationUtils } from "./duration.utils.ts";
import { PersonLogUtils } from "./person-log.utils.ts";
import { ReadyCheckUtils } from "./ready-check.utils.ts";
import { escapeMarkdown } from "./string.utils.ts";

const MINUTE_MS = 60_000n;
const DAY_MS = 24n * 60n * MINUTE_MS;

/**
 * "I am holding": the member keeps their place but is skipped by Call Next while they cover for another player.
 * "I need hold": asks the channel for someone to do that. Whoever answers is put on hold if they're in a queue.
 * To limit abuse, holds are short, limited per person, shown on the display, and can't be started to dodge a call.
 */
export namespace HoldUtils {
	export const SELECT_ID = "hold-cover";
	export const END_ID = "hold-end";
	export const ANSWER_ID = "hold-answer";
	export const CANCEL_REQUEST_ID = "hold-request-cancel";

	const REQUEST_MINUTES = 10n;
	const NOT_IN_QUEUE = "Hold ended, because they're not in a queue any more";

	// Lets the answer to a request be shown only to the person who asked. Lost on restart, then the channel is used.
	const requesterInteractions = new Map<bigint, ModalInteraction>();

	export function getHold(guildId: Snowflake, userId: Snowflake) {
		return db.select().from(HOLD_TABLE).where(and(
			eq(HOLD_TABLE.guildId, guildId),
			eq(HOLD_TABLE.userId, userId),
			eq(HOLD_TABLE.active, true)
		)).get();
	}

	export function getRecentHolds(guildId: Snowflake, minutes: bigint) {
		return db.select().from(HOLD_TABLE)
			.where(and(eq(HOLD_TABLE.guildId, guildId), gt(HOLD_TABLE.startedAt, BigInt(Date.now()) - minutes * MINUTE_MS)))
			.orderBy(desc(HOLD_TABLE.startedAt)).all();
	}

	/** How many of their holds are used up right now. */
	export function countRecent(store: Store, userId: Snowflake) {
		return BigInt(getRecentHolds(store.guild.id, store.dbGuild().holdIntervalMinutes).filter(hold => hold.userId === userId).length);
	}

	function isInQueue(store: Store, userId: Snowflake) {
		return store.dbMembers().some(member => member.userId === userId);
	}

	function findUsedUpProblem(store: Store, userId: Snowflake): string | undefined {
		const { maxHolds, holdIntervalMinutes } = store.dbGuild();
		if (countRecent(store, userId) >= maxHolds) return `You've used all ${maxHolds} of your holds for the last ${DurationUtils.format(holdIntervalMinutes)}.`;
	}

	function findProblem(store: Store, userId: Snowflake): string | undefined {
		if (!store.dbGuild().maxHolds) return "Holds are turned off.";
		if (!isInQueue(store, userId)) return "You aren't in a queue, so there's nothing to hold.";
		if (CallNextUtils.isBeingCalled(store.guild.id, userId)) return "You've been called, so you can't start a hold now. Answer the call first.";
		return findUsedUpProblem(store, userId);
	}

	export async function handleButton(inter: ButtonInteraction) {
		const store = inter.store;
		const hold = getHold(store.guild.id, inter.user.id);
		if (hold) {
			await inter.respond(describe(hold.coveredUserId, hold.endsAt, hold.gameChannel) as any);
			return;
		}
		const problem = findProblem(store, inter.user.id);
		if (problem) {
			await inter.respond(problem);
			return;
		}
		const { holdMinutes, maxHolds, holdIntervalMinutes } = store.dbGuild();
		await inter.respond({
			content:
				"Who are you holding a spot for?\n" +
				`You'll keep your place but won't be called for up to ${holdMinutes} minutes. Their name shows on the queue. ` +
				`You have ${maxHolds - countRecent(store, inter.user.id)} of ${maxHolds} holds left. The limit covers the last ${DurationUtils.format(holdIntervalMinutes)}.`,
			components: [
				new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(
					new UserSelectMenuBuilder().setCustomId(SELECT_ID).setPlaceholder("Choose the person")
				),
			],
		});
	}

	export async function handleSelect(inter: UserSelectMenuInteraction) {
		const store = new Store(inter.guild);
		const covered = inter.users.first();
		const problem =
			(getHold(store.guild.id, inter.user.id) && "You're already holding for someone.") ||
			findProblem(store, inter.user.id) ||
			(covered.id === inter.user.id && "You can't hold for yourself.") ||
			(covered.bot && "You can't hold for a bot.") ||
			(isCovered(store.guild.id, covered.id) && "Someone is already holding for that person.");
		if (problem) {
			await inter.reply({ content: problem, ephemeral: true });
			return;
		}

		const hold = startHold(store, inter.user.id, covered.id);
		await inter.update(describe(hold.coveredUserId, hold.endsAt));

		// They may have asked the channel too, and that's answered now
		const open = db.select().from(HOLD_REQUEST_TABLE)
			.where(and(eq(HOLD_REQUEST_TABLE.guildId, store.guild.id), eq(HOLD_REQUEST_TABLE.userId, covered.id))).get();
		const request = open && claimRequest(store.guild.id, open.id);
		if (request) {
			await deleteRequestMessage(store, request);
			await tellRequester(store, request, `✅ ${userMention(inter.user.id)} (${escapeMarkdown(inter.user.username)}) is holding for you.`);
		}
	}

	function startHold(store: Store, userId: Snowflake, coveredUserId: Snowflake, gameChannel?: string) {
		const now = BigInt(Date.now());
		const hold = db.insert(HOLD_TABLE).values({
			guildId: store.guild.id,
			userId,
			coveredUserId,
			gameChannel,
			startedAt: now,
			endsAt: now + store.dbGuild().holdMinutes * MINUTE_MS,
		}).returning().get();
		PersonLogUtils.add(store.guild.id, userId, "Started a hold for {other}", coveredUserId);
		ReadyCheckUtils.markActive(store, userId);
		updateDisplays(store, userId);
		return hold;
	}

	// ====================================================================
	//                       Asking someone to hold
	// ====================================================================

	export function findRequestProblem(store: Store, userId: Snowflake): string | undefined {
		if (!store.dbGuild().maxHolds) return "Holds are turned off.";
		if (isCovered(store.guild.id, userId)) return "Someone is already holding for you.";
		const open = db.select().from(HOLD_REQUEST_TABLE)
			.where(and(eq(HOLD_REQUEST_TABLE.guildId, store.guild.id), eq(HOLD_REQUEST_TABLE.userId, userId))).get();
		if (open) return "You've already asked. Wait for someone to answer, or cancel that request first.";
	}

	export async function request(inter: ModalInteraction, queue: DbQueue, gameChannel: string) {
		const store = inter.store;
		const problem = findRequestProblem(store, inter.user.id);
		if (problem) {
			await inter.respond(problem);
			return;
		}

		const channel = inter.channel as GuildTextBasedChannel;
		const request = db.insert(HOLD_REQUEST_TABLE).values({
			guildId: store.guild.id,
			userId: inter.user.id,
			queueName: queue.name,
			gameChannel,
			messageChannelId: channel.id,
			expiresAt: BigInt(Date.now()) + REQUEST_MINUTES * MINUTE_MS,
		}).returning().get();
		requesterInteractions.set(request.id, inter);

		// A role that has since been deleted would show as "deleted-role", so leave it out
		const role = queue.holdRoleId && await store.guild.roles.fetch(queue.holdRoleId).catch(() => null);

		try {
			const message = await channel.send({
				content:
					`${role ? `${roleMention(role.id)} ` : ""}${userMention(request.userId)} needs someone to hold their spot in ${bold(escapeMarkdown(request.queueName))}!\n` +
					`If you're in a queue, you'll keep your place while you help. Press ${bold("I can hold")} to see which channel to go to. This closes <t:${request.expiresAt / 1000n}:R>.`,
				components: [
					new ActionRowBuilder<ButtonBuilder>().addComponents(
						new ButtonBuilder().setCustomId(`${ANSWER_ID}:${request.id}`).setLabel("I can hold").setStyle(ButtonStyle.Success),
						new ButtonBuilder().setCustomId(`${CANCEL_REQUEST_ID}:${request.id}`).setLabel("Cancel request").setStyle(ButtonStyle.Secondary)
					),
				],
				allowedMentions: { parse: [], roles: role ? [role.id] : [] },
			});
			db.update(HOLD_REQUEST_TABLE).set({ messageId: message.id }).where(eq(HOLD_REQUEST_TABLE.id, request.id)).run();
		}
		catch (error) {
			console.error("Failed to post hold request:", error);
			claimRequest(request.guildId, request.id);
			requesterInteractions.delete(request.id);
			await inter.respond("I couldn't post in this channel, so nobody was asked.");
			return;
		}
		PersonLogUtils.add(store.guild.id, inter.user.id, `Asked for someone to hold their spot in ${queue.name}`);
		await inter.respond("Asked the channel. You'll see here when someone answers.");
	}

	export async function answerRequest(inter: ButtonInteraction, requestId: bigint) {
		const store = new Store(inter.guild);
		const helperId = inter.user.id;
		const pending = getRequest(store.guild.id, requestId);
		const refusal =
			(!pending && "This request has already been answered or has closed.") ||
			(pending.userId === helperId && "You can't hold for yourself.") ||
			(getHold(store.guild.id, helperId) && "You're already holding for someone.") ||
			(CallNextUtils.isBeingCalled(store.guild.id, helperId) && "You've been called, so you can't hold now. Answer the call first.");
		if (refusal) {
			await inter.respond({ content: refusal, ephemeral: true });
			return;
		}

		const request = claimRequest(store.guild.id, requestId);
		PersonLogUtils.add(store.guild.id, helperId, `Offered to hold for {other} in ${request.queueName}`, request.userId);
		const requester = userMention(request.userId);
		const thanks = `Thanks! ${requester} knows you're coming to hold their spot in ${bold(escapeMarkdown(request.queueName))}. Go to channel ${bold(escapeMarkdown(request.gameChannel))}.`;
		if (!isInQueue(store, helperId)) {
			await inter.respond({ content: `${thanks} You're not in a queue, so there's no place to keep for you.`, ephemeral: true });
		}
		else {
			const problem = findUsedUpProblem(store, helperId);
			if (problem) {
				await inter.respond({ content: `${thanks}\n⚠️ ${problem} You can still help, but you could be called while you do.`, ephemeral: true });
			}
			else {
				const hold = startHold(store, helperId, request.userId, request.gameChannel);
				const { content, components } = describe(hold.coveredUserId, hold.endsAt);
				await inter.respond({ content: `${thanks} You'll keep your place in every queue you're in, and you won't be called.\n${content}`, components, ephemeral: true });
			}
		}

		await deleteRequestMessage(store, request);
		await tellRequester(store, request, `✅ ${userMention(helperId)} (${escapeMarkdown(inter.user.username)}) is coming to hold your spot in ${bold(escapeMarkdown(request.queueName))}.`);
	}

	export async function cancelRequest(inter: ButtonInteraction, requestId: bigint) {
		const store = new Store(inter.guild);
		const request = getRequest(store.guild.id, requestId);
		if (request && request.userId !== inter.user.id && !AdminUtils.isAdmin(store, inter.member)) {
			await inter.respond({ content: "Only the person who asked or an admin can cancel this.", ephemeral: true });
			return;
		}
		claimRequest(store.guild.id, requestId);
		requesterInteractions.delete(requestId);
		await inter.respond({ content: "Request cancelled.", ephemeral: true });
		if (request) await deleteRequestMessage(store, request);
	}

	/** Called on a timer. */
	export async function expireRequests() {
		const expired = db.select().from(HOLD_REQUEST_TABLE).where(lte(HOLD_REQUEST_TABLE.expiresAt, BigInt(Date.now()))).all();
		for (const { id, guildId } of expired) {
			const guild = await ClientUtils.getGuild(guildId);
			if (!guild) continue;
			const request = claimRequest(guildId, id);
			if (!request) continue; // answered in the meantime
			const store = new Store(guild);
			await deleteRequestMessage(store, request);
			await tellRequester(store, request, `Nobody answered your request for someone to hold your spot in ${bold(escapeMarkdown(request.queueName))}. You can ask again.`);
		}
	}

	function getRequest(guildId: Snowflake, id: bigint) {
		return db.select().from(HOLD_REQUEST_TABLE).where(and(eq(HOLD_REQUEST_TABLE.guildId, guildId), eq(HOLD_REQUEST_TABLE.id, id))).get();
	}

	/** Deleting the row decides who answered, so only one person can. */
	function claimRequest(guildId: Snowflake, id: bigint) {
		return db.delete(HOLD_REQUEST_TABLE).where(and(eq(HOLD_REQUEST_TABLE.guildId, guildId), eq(HOLD_REQUEST_TABLE.id, id))).returning().get();
	}

	async function deleteRequestMessage(store: Store, request: DbHoldRequest) {
		if (!request.messageId) return;
		const channel = await store.jsChannel(request.messageChannelId) as GuildTextBasedChannel;
		await channel?.messages.delete(request.messageId).catch(() => null);
	}

	async function tellRequester(store: Store, request: DbHoldRequest, text: string) {
		const inter = requesterInteractions.get(request.id);
		requesterInteractions.delete(request.id);
		if (inter) {
			try {
				await (inter as any).followUp({ content: text, ephemeral: true, allowedMentions: { parse: [] } });
				await inter.deleteReply().catch(() => null); // "Asked the channel" is out of date now
				return;
			}
			catch {
				// too late for a private message
			}
		}
		const channel = await store.jsChannel(request.messageChannelId) as GuildTextBasedChannel;
		await channel?.send({ content: `${userMention(request.userId)} ${text}`, allowedMentions: { parse: [], users: [request.userId] } }).catch(() => null);
	}

	// ====================================================================
	//                            Ending a hold
	// ====================================================================

	export async function handleEnd(inter: ButtonInteraction) {
		endHold(inter.store, inter.user.id);
		await inter.update({ content: "Hold ended. You can be called again.", components: [] });
	}

	export function endHold(store: Store, userId: Snowflake, reason?: string) {
		const ended = db.update(HOLD_TABLE).set({ active: false }).where(and(
			eq(HOLD_TABLE.guildId, store.guild.id),
			eq(HOLD_TABLE.userId, userId),
			eq(HOLD_TABLE.active, true)
		)).returning().all();
		if (ended.length) {
			if (reason) PersonLogUtils.add(store.guild.id, userId, reason);
			else PersonLogUtils.addWithActor(store, userId, store.actorId === userId ? "Ended their hold" : "Hold was ended");
			restartActivityTimer(store.guild.id, userId);
			updateDisplays(store, userId);
		}
		return ended.length > 0;
	}

	/** Adds the length of one hold. It doesn't use up another one. */
	export function extendHold(store: Store, userId: Snowflake) {
		const hold = getHold(store.guild.id, userId);
		if (!hold) return;
		const { holdMinutes } = store.dbGuild();
		PersonLogUtils.addWithActor(store, userId, `Was given ${holdMinutes} more minutes for their hold`);
		return db.update(HOLD_TABLE).set({ endsAt: hold.endsAt + holdMinutes * MINUTE_MS }).where(eq(HOLD_TABLE.id, hold.id)).returning().get();
	}

	/** Holds from the last 30 days, newest first. */
	export function getHolds(guildId: Snowflake, userId: Snowflake) {
		return db.select().from(HOLD_TABLE).where(and(eq(HOLD_TABLE.guildId, guildId), eq(HOLD_TABLE.userId, userId))).orderBy(desc(HOLD_TABLE.startedAt)).all();
	}

	/** Someone who isn't in a queue any more has no place to keep. Without this, the hold would still be there when they join again. */
	export function endHoldIfNotInQueue(store: Store, userId: Snowflake) {
		if (getHold(store.guild.id, userId) && !isInQueue(store, userId)) endHold(store, userId, NOT_IN_QUEUE);
	}

	/** They were busy covering for someone, so that time doesn't count as being inactive. */
	function restartActivityTimer(guildId: Snowflake, userId: Snowflake) {
		db.update(MEMBER_TABLE).set({ confirmedTime: BigInt(Date.now()) })
			.where(and(eq(MEMBER_TABLE.guildId, guildId), eq(MEMBER_TABLE.userId, userId))).run();
	}

	/** Called on a timer. Also ends holds of people who are no longer in a queue, for example because it was deleted. */
	export async function expireHolds() {
		const now = BigInt(Date.now());
		const expired = db.select().from(HOLD_TABLE).where(eq(HOLD_TABLE.active, true)).all()
			.filter(hold => hold.endsAt <= now || !db.select().from(MEMBER_TABLE)
				.where(and(eq(MEMBER_TABLE.guildId, hold.guildId), eq(MEMBER_TABLE.userId, hold.userId))).get());
		for (const hold of expired) {
			db.update(HOLD_TABLE).set({ active: false }).where(eq(HOLD_TABLE.id, hold.id)).run();
			PersonLogUtils.add(hold.guildId, hold.userId, hold.endsAt <= now ? "Hold ran out" : NOT_IN_QUEUE);
			restartActivityTimer(hold.guildId, hold.userId);
			const guild = await ClientUtils.getGuild(hold.guildId);
			if (guild) updateDisplays(new Store(guild), hold.userId);
		}
		db.delete(HOLD_TABLE).where(and(eq(HOLD_TABLE.active, false), lte(HOLD_TABLE.startedAt, BigInt(Date.now()) - 30n * DAY_MS))).run();
	}

	function isCovered(guildId: Snowflake, coveredUserId: Snowflake) {
		return Boolean(db.select().from(HOLD_TABLE).where(and(
			eq(HOLD_TABLE.guildId, guildId),
			eq(HOLD_TABLE.coveredUserId, coveredUserId),
			eq(HOLD_TABLE.active, true)
		)).get());
	}

	function updateDisplays(store: Store, userId: Snowflake) {
		const queueIds = uniq(store.dbMembers().filter(member => member.userId === userId).map(member => member.queueId));
		DisplayUtils.requestDisplaysUpdate({ store: new Store(store.guild), queueIds });
	}

	function describe(coveredUserId: Snowflake, endsAt: bigint, gameChannel?: string) {
		return {
			content: `You're holding for ${userMention(coveredUserId)}. It ends ${bold(`<t:${endsAt / 1000n}:R>`)}.${gameChannel ? ` Channel: ${bold(escapeMarkdown(gameChannel))}.` : ""}\n` +
				`Done early? Press ${bold("I'm free now")}. If you lose this message, press ${bold("I am holding")} on the queue to get it back.`,
			components: [
				new ActionRowBuilder<ButtonBuilder>().addComponents(
					new ButtonBuilder().setCustomId(END_ID).setLabel("I'm free now").setStyle(ButtonStyle.Success)
				),
			],
		};
	}
}
