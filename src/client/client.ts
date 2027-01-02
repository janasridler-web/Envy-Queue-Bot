import { Client as DiscordClient, GatewayIntentBits, LimitedCollection, type Message, Options } from "discord.js";

import { checkForMigration } from "../db/legacy-migration/migrate.ts";
import { Store } from "../db/store.ts";
import { ClientListeners } from "../listeners/client.listeners.ts";
import { ApplicationUtils } from "../utils/application.utils.ts";
import { ClientUtils } from "../utils/client.utils.ts";
import { GuildBlacklistUtils } from "../utils/guild-blacklist.utils.ts";
import { WaitlistUtils } from "../utils/waitlist.utils.ts";
import { ScheduleUtils } from "../utils/schedule.utils.ts";
import { Website } from "../website/server.ts";

export const CLIENT = new DiscordClient({
	intents: [
		// Required for guild / channel updates
		GatewayIntentBits.Guilds,
		// Required for voice updates
		GatewayIntentBits.GuildVoiceStates,
		// Required for DisplayUpdateType.LatestMessage
		GatewayIntentBits.GuildMessages,
		// Required for applications to join the server
		GatewayIntentBits.GuildModeration,
	],
	makeCache: Options.cacheWithLimits({
		...Options.DefaultMakeCacheSettings,
		UserManager: {
			maxSize: 0,
			keepOverLimit: user => user.id === user.client.user.id,
		},
		GuildMemberManager: {
			maxSize: 1000,
			keepOverLimit: member => member.user.id === member.client.user.id,
		},
		GuildMessageManager: {
			maxSize: 0,
			keepOverLimit: (value: Message<true>, _key: string, collection: LimitedCollection<string, Message<true>>) => {
				if (value.author == null || value.client?.user == null || value.author.id !== value.client.user.id) {
					return false;
				}
				if (collection.size >= 10) {
					collection.delete(collection.firstKey());
				}
				return true;
			},
		},
		// Disable caching for unused features
		BaseGuildEmojiManager: 0,
		GuildEmojiManager: 0,
		GuildBanManager: 0,
		GuildInviteManager: 0,
		MessageManager: 0,
		GuildTextThreadManager: 0,
		ReactionManager: 0,
		ReactionUserManager: 0,
		GuildStickerManager: 0,
		GuildScheduledEventManager: 0,
		ThreadManager: 0,
		PresenceManager: 0,
	}),
	sweepers: {
		...Options.DefaultSweeperSettings,
		messages: {
			interval: 36_000, // Every 10 hours.
			lifetime: 36_000, // Remove messages older than 10 hours.
		},
	},
	shards: "auto",
});

export namespace Client {
	export async function start() {
		try {
			console.time("READY");

			ClientListeners.load();

			ClientUtils.verifyRequiredEnvironmentVariables();

			await ClientUtils.login();

			await checkForMigration();

			await ClientUtils.registerCommands();

			ScheduleUtils.loadSchedules();

			console.timeEnd("READY");

			// Post-bot-startup tasks

			ClientUtils.loadTopGGAutoPoster();

			// Force fetch of all guilds
			await CLIENT.guilds.fetch();

			// Recover existing queue displays after startup
			await ClientUtils.recoverQueueDisplays();

			WaitlistUtils.start();

			Website.start();

			await ScheduleUtils.catchUpPriority();

			for (const guild of CLIENT.guilds.cache.values()) await GuildBlacklistUtils.postMissingReports(new Store(guild));

			ApplicationUtils.start();

			ClientUtils.checkForOfflineVoiceChanges();

			ClientUtils.checkForPatchNotes();
		}
		catch (e) {
			const { message, stack } = e as Error;
			console.error("Failed to start bot:");
			console.error(`Error: ${message}`);
			console.error(`Stack Trace: ${stack}`);
		}
	}
}
